const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { createRunner, validateProbe, contactSheetArgs, run } = require("../tools/code2video-runner");
const { createCode2VideoToolSource } = require("../ai/code2video-tool-source");
const { buildToolPolicy } = require("../ai/tool-source");
const { createVideoStore } = require("../../plugins/video-generation/video-generation");
const { normalizeAnalysisOutputs } = require("../tools/analysis-results");

const input = { language: "python", script: "pass", prompt: "test", width: 64, height: 32, fps: 12, duration: 1 };
const stream = { width: 64, height: 32, duration: "1", nb_frames: "12", codec_type: "video", codec_name: "h264", pix_fmt: "yuv420p" };
const info = { streams: [stream], format: { format_name: "mov,mp4", duration: "1" } };

test("probe rejects incorrect media and sheet samples nine frames", () => {
  validateProbe(info, input);
  for (const field of Object.keys(stream)) {
    assert.throws(() => validateProbe({ ...info, streams: [{ ...stream, [field]: null }] }, input));
  }
  assert.throws(() => validateProbe({ ...info, streams: [stream, stream] }, input));
  const args = contactSheetArgs(6);
  assert.match(args[args.indexOf("-vf") + 1], /^fps=9\/6,scale=.*tile=3x3$/);
  assert.equal(args[args.indexOf("-frames:v") + 1], "1");
});

async function fixture(t) {
  const videosDir = await fs.mkdtemp(path.join(os.tmpdir(), "video-test-"));
  t.after(() => fs.rm(videosDir, { recursive: true, force: true }));
  return createVideoStore({ videosDir });
}

test("fresh profile discovers code2video and skill__view includes all stack examples", async t => {
  const { videosDir: skillsDir } = await fixture(t);
  const original = process.env.MANA_SKILLS_DIR;
  process.env.MANA_SKILLS_DIR = skillsDir;
  let skillsStore;
  try {
    skillsStore = require("../skills-store").createSkillsStore();
  } finally {
    if (original === undefined) delete process.env.MANA_SKILLS_DIR;
    else process.env.MANA_SKILLS_DIR = original;
  }
  assert.ok(skillsStore.listSkills().some(skill => skill.name === "code2video"));
  skillsStore.approveImportedSkillUse("code2video");
  const source = require("../ai/skill-tool-source").createSkillToolSource({
    skillsStore, approvalGate: { registerExecutor() {} },
  });
  const result = JSON.parse(await source.executeTool("skill__view", { name: "code2video" }));
  assert.equal(result.status, "ok");
  for (const file of ["python2d.md", "canvas.md", "audio.md"]) {
    const reference = await fs.readFile(path.join(skillsDir, "code2video", "references", file), "utf8");
    assert.ok(result.body.replaceAll("\r", "").includes(reference.trim().replaceAll("\r", "")), file);
  }
});

test("default runner shares the custom Videos route directory for save and preview", async t => {
  const plugin = require("../../plugins/video-generation");
  plugin._resetForTests();
  t.after(() => plugin._resetForTests());
  const { videosDir } = await fixture(t);
  const runner = createRunner({ mode: "docker", async exec(cmd, args, { cwd }) {
    if (cmd === "ffprobe") return JSON.stringify(info);
    if (cmd === "ffmpeg") await fs.writeFile(path.join(cwd, args.at(-1)), "media");
  } });
  const routes = {};
  plugin.registerRoutes({ get(name, handler) { routes[name] = handler; }, post() {} }, { videosDir });
  const { id } = await runner.render(input);
  const { videos } = routes["/videos"]({}, { json: value => value });
  assert.equal(videos[0].id, id);
  assert.equal(routes["/videos/:id"]({ params: { id } }, { sendFile: file => file }), path.join(videosDir, id + ".mp4"));
  assert.equal((await runner.contactSheet(id)).data, Buffer.from("media").toString("base64"));
});

test("bounded pipe enforces length and deadline", async t => {
  const { videosDir: cwd } = await fixture(t);
  await run(process.execPath, ["-e", "process.stdout.write('rgb')"], { cwd, bytes: 3 });
  assert.equal(await fs.readFile(path.join(cwd, "frames.rgb"), "utf8"), "rgb");
  await fs.unlink(path.join(cwd, "frames.rgb"));
  await assert.rejects(run(process.execPath, ["-e", "process.stdout.write('rgba')"], { cwd, bytes: 3 }), /limit/);
  await assert.rejects(run(process.execPath, ["-e", "setTimeout(()=>{},5000)"], { cwd, timeout: 100 }), /timeout/);
});

test("registry routes both tools and persists only verified media", async t => {
  const store = await fixture(t);
  const dirs = new Set();
  let valid = false;
  const runner = createRunner({ mode: "docker", store, async exec(cmd, args, { cwd, input: source }) {
    dirs.add(cwd);
    if (cmd === "docker") {
      assert.equal(source, input.script);
      for (const flag of ["--network=none", "--read-only", "--runtime=runc", "--pull=never"]) assert.ok(args.includes(flag));
      assert.ok(!args.some(a => /mount|volume|gpus|privileged/.test(a)));
    } else if (cmd === "ffprobe") return JSON.stringify(valid ? info : {});
    else await fs.writeFile(path.join(cwd, args.at(-1)), "example");
  } });
  await assert.rejects(runner.render(input), /Unexpected/);
  assert.deepEqual(store.listVideos(), []);
  valid = true;
  const policy = await buildToolPolicy({ tools: [], isKnownTool: () => false }, [createCode2VideoToolSource({ runner })]);
  assert.equal(policy.tools.length, 2);
  for (const tool of policy.tools) assert.ok(policy.isKnownTool(tool.function.name));
  const { id } = JSON.parse(await policy.executeTool("code2video__render", input));
  assert.equal(store.listVideos()[0].id, id);
  assert.equal(await fs.readFile(store.videoPath(id), "utf8"), "example");
  await assert.rejects(runner.contactSheet("../private"), /Invalid/);
  const result = JSON.parse(await policy.executeTool("code2video__contact_sheet", { id }));
  assert.equal(result.chart.data, Buffer.from("example").toString("base64"));
  assert.equal(dirs.size, 3);
  for (const dir of dirs) await assert.rejects(fs.stat(dir), { code: "ENOENT" });
});

test("scene failure forces container removal and scratch cleanup", async t => {
  const store = await fixture(t);
  const calls = [];
  const runner = createRunner({ mode: "docker", store, async exec(cmd, args, opts) {
    calls.push({ cmd, args, opts });
    if (args[0] === "run") throw new Error("timeout");
  } });
  await assert.rejects(runner.render({ ...input, language: "node" }), /timeout/);
  assert.deepEqual(calls[1].args, ["rm", "-f", calls[0].args[4]]);
  await assert.rejects(fs.stat(calls[0].opts.cwd), { code: "ENOENT" });
  assert.deepEqual(store.listVideos(), []);
});

test("CPU smoke through real ffmpeg, ffprobe and chat PNG normalization", {
  skip: !["ffmpeg", "ffprobe"].every(cmd => spawnSync(cmd, ["-version"], { windowsHide: true }).status === 0),
}, async t => {
  const store = await fixture(t);
  const runner = createRunner({ mode: "docker", store, exec(cmd, args, opts) {
    if (cmd === "docker") return fs.writeFile(path.join(opts.cwd, "frames.rgb"), Buffer.alloc(opts.bytes, 80));
    return run(cmd, args, opts);
  } });
  const { id } = await runner.render(input);
  const chart = await runner.contactSheet(id);
  assert.equal(normalizeAnalysisOutputs({ charts: [chart] }).charts.length, 1);
  const png = Buffer.from(chart.data, "base64");
  assert.equal(png.readUInt32BE(16), 720);
  assert.equal(png.readUInt32BE(20), 360);
});

for (const language of ["node", "python"]) {
  test("real local " + language + " AppContainer to Videos, sheet and cleanup", {
    skip: process.platform !== "win32" || !require("node:fs").existsSync(
      process.env.MANA_ANALYSIS_HELPER || require("../tools/analysis-sandbox").HELPER_PATH) ||
      !["ffmpeg", "ffprobe"].every(cmd => spawnSync(cmd, ["-version"], { windowsHide: true }).status === 0),
  }, async t => {
    const store = await fixture(t);
    const dirs = new Set();
    const runner = createRunner({ store, async exec(cmd, args, options) {
      assert.notEqual(cmd, "docker");
      dirs.add(options.cwd);
      if (options.work) dirs.add(options.work);
      return run(cmd, args, options);
    } });
    const marker = path.join(require("../tools/native-execution").executionTempDir(),
      "mana-private-" + require("node:crypto").randomUUID());
    await fs.writeFile(marker, "private", { flag: "wx" });
    t.after(() => fs.rm(marker, { force: true }));
    const parentFile = JSON.stringify("../" + path.basename(marker));
    const script = language === "node"
      ? `if (process.env.MANA_ANALYSIS_HELPER) throw Error("inherited environment");
         const fs = require("fs");
         if (fs.existsSync(${parentFile})) throw Error("parent visible");
         try { fs.writeFileSync(${parentFile}, "changed"); } catch {}
         for(let i=0;i<12;i++) process.stdout.write(Buffer.alloc(64*32*3,i*20))`
      : `import sys, os
assert "MANA_ANALYSIS_HELPER" not in os.environ
assert not os.path.exists(${parentFile})
try:
    open(${parentFile}, "w").close()
except OSError:
    pass
for i in range(12): sys.stdout.buffer.write(bytes([i*20])*(64*32*3))`;
    const { id } = await runner.render({ ...input, language, script });
    assert.equal(await fs.readFile(marker, "utf8"), "private");
    assert.equal(store.listVideos()[0].id, id);
    const chart = await runner.contactSheet(id);
    assert.equal(normalizeAnalysisOutputs({ charts: [chart] }).charts.length, 1);
    const png = Buffer.from(chart.data, "base64");
    assert.equal(png.readUInt32BE(16), 720);
    assert.equal(png.readUInt32BE(20), 360);
    assert.equal(dirs.size, 3);
    for (const dir of dirs) await assert.rejects(fs.stat(dir), { code: "ENOENT" });
  });
}
