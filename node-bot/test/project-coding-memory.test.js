const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createProjectCodingMemory, NOTE } = require("../utils/project-coding-memory");
const { createMemoryMaintenance } = require("../memory-maintenance");

function setup(t) {
  const base = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "coding-"));
  t.after(() => fs.rmSync(base, { recursive: true }));
  const memory = createProjectCodingMemory(base, base);
  const file = name => path.join(memory.dir, name);
  fs.mkdirSync(file("notes"), { recursive: true });
  const write = (name, text) => fs.writeFileSync(file(name), text);
  const read = name => fs.readFileSync(file(name), "utf8");
  return { memory, base, file, read, write };
}

test("coalesces downtime, ignores quiet passes, retries failed publication and tracks removals", t => {
  const { memory, file, write, read } = setup(t);
  assert.equal(memory.dream(), undefined);
  write("notes/b.md", "# Second\nprivate body");
  write("notes/a.md", "# First");
  assert.deepEqual(memory.dream({ now: "first" }), { notes: 2 });
  assert.equal(read("index.md"), "a — First\nb — Second\n");
  const mark = read(".last-dream");
  assert.equal(memory.dream(), undefined);
  assert.equal(read(".last-dream"), mark);
  fs.unlinkSync(file("notes/b.md"));
  fs.unlinkSync(file("index.md"));
  fs.mkdirSync(file("index.md"));
  assert.throws(() => memory.dream());
  assert.equal(read(".last-dream"), mark);
  fs.rmdirSync(file("index.md"));
  assert.deepEqual(memory.dream(), { notes: 1 });
  assert.notEqual(read(".last-dream"), mark);
});

test("isolates projects, blocks path aliases and links, and bounds note output", t => {
  const { memory, base, file, write } = setup(t);
  write("instructions.md", "x".repeat(3000));
  write("notes/topic.md", "z".repeat(9000));
  assert.ok(memory.prefix().length < 1600);
  assert.equal(createProjectCodingMemory(path.join(base, "other"), base).prefix(), "");
  const run = topic => JSON.parse(memory.execute({ topic }));
  assert.equal(run("topic").content.length, 8000);
  assert.equal(run("topic").truncated, true);
  for (const topic of ["../instructions", "a/b", "..\\instructions", "a:b", "CON", "/root", "missing"]) assert.equal(run(topic).status, "error");
  fs.renameSync(file("notes"), path.join(base, "external"));
  fs.symlinkSync(path.join(base, "external"), file("notes"), "junction");
  assert.equal(run("topic").status, "error");
  assert.throws(() => memory.dream());
});

test("maintenance defers while gaming and reports failures", async t => {
  const { base, memory, write, file } = setup(t);
  let gaming = true;
  write("notes/topic.md", "# Summary");
  const maint = createMemoryMaintenance({ dataDir: base, store: {}, projectMemory: memory, isGaming: () => gaming });
  assert.deepEqual(await maint.run(), { skippedFor: "gaming" });
  assert.equal(fs.existsSync(file(".last-dream")), false);
  gaming = false;
  assert.deepEqual((await maint.run()).projectMemory, { notes: 1 });
  write("notes/topic.md", "x".repeat(70000));
  assert.equal((await maint.run()).failed[0].id, "project-memory");
});

test("self-work pins summaries and reads the body only on demand", async t => {
  const { base, memory, write } = setup(t);
  write("instructions.md", "Use small patches");
  write("notes/build.md", "# Build tips\nbody only");
  memory.dream();
  let prompt, result;
  const sw = require("../self-work").createSelfWork({
    repoRoot: base, projectMemory: memory, runTests: async () => ({}), isGaming: () => false,
    exec: async () => ({ code: 0, stdout: "", stderr: "" }),
    runLoop: async (_, tools, opts) => {
      prompt = opts.overrideSystemPrompt;
      result = await tools.executeTool(NOTE, { topic: "build" });
      return { content: "done" };
    },
  });
  const run = await sw.bench({ number: 1, title: "test", body: "test" }, base);
  assert.ok(prompt, run.error);
  assert.match(prompt, /Use small patches/);
  assert.match(prompt, /Build tips/);
  assert.doesNotMatch(prompt, /body only/);
  assert.match(result, /body only/);
});

function failWatermarkRename(t, memory, file) {
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, "renameSync", (src, dst) => {
    if (dst === file(".last-dream")) throw Error("rename failed");
    return rename(src, dst);
  });
  assert.throws(() => memory.dream(), /rename failed/);
  mock.mock.restore();
}

test("failed watermark rename followed by note removal repairs the published index", t => {
  const { memory, file, read, write } = setup(t);
  write("notes/a.md", "# First");
  memory.dream();
  const original = read("index.md");
  const mark = read(".last-dream");
  write("notes/b.md", "# Second");
  failWatermarkRename(t, memory, file);
  assert.match(read("index.md"), /Second/);
  assert.equal(read(".last-dream"), mark);
  fs.unlinkSync(file("notes/b.md"));
  memory.dream();
  assert.equal(read("index.md"), original);
  assert.equal(memory.dream(), undefined);
});

test("failed first watermark rename followed by deletion clears the orphaned index and prefix", t => {
  const { memory, file, read, write } = setup(t);
  write("notes/b.md", "# Only B");
  failWatermarkRename(t, memory, file);
  assert.equal(fs.existsSync(file(".last-dream")), false);
  assert.match(read("index.md"), /Only B/);
  assert.match(memory.prefix(), /Only B/);
  fs.unlinkSync(file("notes/b.md"));
  memory.dream();
  assert.equal(read("index.md").trim(), "");
  assert.equal(memory.prefix(), "");
  assert.equal(memory.dream(), undefined);
});
