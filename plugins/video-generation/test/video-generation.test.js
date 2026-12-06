const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  framesForSeconds, normalizeRequest, buildH3Graph, createComfyUiVideoBackend, createVideoStore, DEFAULT_FILES,
} = require("../video-generation");
const plugin = require("../index");

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "mana-videos-"));
const json = (body, ok = true) => ({ ok, status: ok ? 200 : 500, json: async () => body, text: async () => JSON.stringify(body) });

test("frames snap to H3's 17k+5 grid like ComfyUI's template", () => {
  assert.equal(framesForSeconds(5), 124);
  assert.equal(framesForSeconds(15), 362);
  assert.equal(framesForSeconds(2), 56);
  for (const s of [2, 3.5, 7, 11, 15]) assert.equal(framesForSeconds(s) % 17, 5);
});

test("requests are validated and trimmed", () => {
  assert.throws(() => normalizeRequest({ prompt: "  " }), /prompt is required/);
  assert.throws(() => normalizeRequest({ prompt: "x", seconds: 16 }), /between 2 and 15/);
  assert.throws(() => normalizeRequest({ prompt: "x", aspect: "wide" }), /aspect must be/);
  assert.deepEqual(normalizeRequest({ prompt: " a cat ", firstFrameBase64: "data:image/png;base64,QUJD" }),
    { prompt: "a cat", seconds: 5, aspect: "landscape", firstFrameBase64: "QUJD" });
});

test("graph uses the Turbo LoRA at 8 steps, plain model at 20, and wires a first frame", () => {
  const turbo = buildH3Graph({ prompt: "p", seconds: 5, aspect: "portrait", seed: 7 });
  assert.equal(turbo[2].inputs.lora_name, DEFAULT_FILES.turboLora);
  assert.deepEqual(turbo[9].inputs.model, ["2", 0]);
  assert.equal(turbo[9].inputs.steps, 8);
  assert.deepEqual([turbo[6].inputs.width, turbo[6].inputs.height, turbo[6].inputs.length], [768, 1344, 124]);
  assert.equal(turbo[10], undefined);

  const plain = buildH3Graph({ prompt: "p", seconds: 5, aspect: "landscape", seed: 7, turbo: false, firstFrameName: "f.png" });
  assert.equal(plain[2], undefined);
  assert.deepEqual(plain[11].inputs.model, ["1", 0]);
  assert.equal(plain[9].inputs.steps, 20);
  assert.equal(plain[10].inputs.image, "f.png");
  assert.deepEqual(plain[6].inputs.first_frame, ["10", 0]);
});

function fakeComfy({ historyStatus } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init });
    if (url.endsWith("/upload/image")) return json({ name: "first.png", subfolder: "" });
    if (url.endsWith("/prompt")) return json({ prompt_id: "p1" });
    if (url.includes("/history/p1")) {
      return json({ p1: historyStatus
        ? { status: historyStatus, outputs: {} }
        : { status: { status_str: "success" }, outputs: { 16: { images: [{ filename: "mana/video_00001_.mp4", subfolder: "", type: "output" }] } } } });
    }
    if (url.includes("/view?")) return { ok: true, arrayBuffer: async () => Buffer.from("MP4DATA") };
    if (url.endsWith("/queue") || url.endsWith("/interrupt")) return json({});
    throw new Error(`unexpected ${url}`);
  };
  return { calls, fetchImpl };
}

test("ComfyUI backend uploads the first frame, queues the graph and returns the MP4", async () => {
  const comfy = fakeComfy();
  const backend = createComfyUiVideoBackend({ baseUrl: "http://127.0.0.1:8188", fetchImpl: comfy.fetchImpl, pollIntervalMs: 1 });
  const out = await backend({ prompt: "rain on a window", seconds: 5, aspect: "landscape", firstFrameBase64: "QUJD" });
  assert.equal(out.buffer.toString(), "MP4DATA");
  assert.equal(out.ext, "mp4");
  const queued = JSON.parse(comfy.calls.find((c) => c.url.endsWith("/prompt")).init.body).prompt;
  assert.equal(queued[6].inputs.prompt, "rain on a window");
  assert.equal(queued[10].inputs.image, "first.png");
});

test("ComfyUI execution errors surface their real cause", async () => {
  const comfy = fakeComfy({ historyStatus: { status_str: "error", messages: [["execution_error", { exception_message: "CUDA out of memory" }]] } });
  const backend = createComfyUiVideoBackend({ baseUrl: "http://127.0.0.1:8188", fetchImpl: comfy.fetchImpl, pollIntervalMs: 1 });
  await assert.rejects(backend({ prompt: "x", seconds: 5, aspect: "landscape" }), /CUDA out of memory/);
});

test("a render that stops making progress is stopped in ComfyUI and reported", async () => {
  const comfy = fakeComfy({ historyStatus: { status_str: "running" } });
  let socket;
  class FakeWs { constructor(url) { this.url = url; socket = this; } close() { this.closed = true; } }
  const backend = createComfyUiVideoBackend({
    baseUrl: "http://127.0.0.1:8188", fetchImpl: comfy.fetchImpl, pollIntervalMs: 2, stallMs: 30, WebSocketImpl: FakeWs,
  });
  const run = backend({ prompt: "x", seconds: 5, aspect: "landscape" });
  await new Promise((r) => setTimeout(r, 5));
  socket.onmessage({ data: JSON.stringify({ type: "progress", data: { prompt_id: "someone-else" } }) }); // ignored
  socket.onmessage({ data: JSON.stringify({ type: "progress", data: { prompt_id: "p1", value: 1, max: 8 } }) });
  await assert.rejects(run, /no progress for/);
  assert.match(socket.url, /^ws:\/\/127\.0\.0\.1:8188\/ws\?clientId=/);
  assert.ok(socket.closed);
  const interrupt = comfy.calls.find((c) => c.url.endsWith("/interrupt"));
  assert.deepEqual(JSON.parse(interrupt.init.body), { prompt_id: "p1" });
});

test("cancelling a running render also cancels it in ComfyUI", async () => {
  const comfy = fakeComfy({ historyStatus: { status_str: "running" } });
  const backend = createComfyUiVideoBackend({ baseUrl: "http://127.0.0.1:8188", fetchImpl: comfy.fetchImpl, pollIntervalMs: 2, WebSocketImpl: null });
  const controller = new AbortController();
  const run = backend({ prompt: "x", seconds: 5, aspect: "landscape" }, { signal: controller.signal });
  setTimeout(() => controller.abort(), 10);
  await assert.rejects(run, /cancelled/);
  assert.deepEqual(JSON.parse(comfy.calls.find((c) => c.url.endsWith("/queue")).init.body), { delete: ["p1"] });
  assert.ok(comfy.calls.some((c) => c.url.endsWith("/interrupt")));
});

test("store runs jobs one at a time inside the lease and prunes the oldest videos", async () => {
  let t = 0;
  const store = createVideoStore({ videosDir: tmpDir(), maxVideos: 2, now: () => ++t });
  let running = 0, maxRunning = 0, leases = 0;
  const backend = async () => {
    running++; maxRunning = Math.max(maxRunning, running);
    await new Promise((r) => setTimeout(r, 5));
    running--;
    return { buffer: Buffer.from("v"), ext: "mp4" };
  };
  const runExclusive = async (fn) => { leases++; return fn(); };
  const jobs = ["one", "two", "three"].map((prompt) => store.startJob({ prompt }, { backend, runExclusive }));
  assert.equal(jobs[0].status, "queued");
  await store.idle();
  assert.equal(maxRunning, 1);
  assert.equal(leases, 3);
  assert.deepEqual(jobs.map((j) => store.getJob(j.id).status), ["done", "done", "done"]);
  assert.deepEqual(store.listVideos().map((v) => v.prompt), ["three", "two"]);
  const oldest = store.getJob(jobs[0].id).video.id;
  assert.equal(store.videoPath(oldest), null);
  assert.ok(fs.existsSync(store.videoPath(store.getJob(jobs[2].id).video.id)));
  assert.equal(store.videoPath("../secrets"), null);
});

test("a queued job can be cancelled and never runs", async () => {
  const store = createVideoStore({ videosDir: tmpDir() });
  let ran = 0;
  const backend = async () => { ran++; return { buffer: Buffer.from("v"), ext: "mp4" }; };
  store.startJob({ prompt: "first" }, { backend });
  const second = store.startJob({ prompt: "second" }, { backend });
  assert.equal(store.cancelJob(second.id).status, "cancelled");
  await store.idle();
  assert.equal(ran, 1);
  assert.equal(store.getJob(second.id).status, "cancelled");
});

test("agent tool asks for approval before any clip and reports job status", async () => {
  plugin._resetForTests();
  const requests = [];
  const executors = {};
  const approvalGate = {
    registerExecutor: (kind, fn) => { executors[kind] = fn; },
    requestApproval: async (kind, req) => { requests.push({ kind, req }); return { status: "pending", id: "a1" }; },
  };
  const source = plugin.createVideoToolSource({ approvalGate, env: {}, videosDir: tmpDir() });
  assert.deepEqual(source.listToolSchemas().map((t) => t.function.name), ["video__generate", "video__status"]);
  const out = JSON.parse(await source.executeTool("video__generate", { prompt: "a fox in snow", seconds: 6 }));
  assert.equal(out.status, "pending");
  assert.equal(requests[0].kind, "video-generate");
  assert.match(requests[0].req.summary, /6s landscape video.*a fox in snow/);
  // approved, but no ComfyUI configured: the executor fails loudly instead of queueing nothing
  await assert.rejects(executors["video-generate"](requests[0].req.payload), /no video backend configured/);
  assert.match(await source.executeTool("video__status", { id: "nope" }), /no video job/);
});

test("routes: 503 without a backend, 202 with one, then the finished file is served", async () => {
  plugin._resetForTests();
  const routes = {};
  const app = { get: (p, h) => { routes[`GET ${p}`] = h; }, post: (p, h) => { routes[`POST ${p}`] = h; } };
  const res = () => {
    const r = { code: 200 };
    r.status = (c) => { r.code = c; return r; };
    r.json = (b) => { r.body = b; return r; };
    r.sendFile = (f) => { r.file = f; return r; };
    return r;
  };
  const videosDir = tmpDir();
  plugin.registerRoutes(app, { env: {}, videosDir });
  const missing = routes["POST /video/generate"]({ body: { prompt: "x" } }, res());
  assert.equal(missing.code, 503);

  plugin._resetForTests();
  const comfy = fakeComfy();
  plugin.registerRoutes(app, { env: { MANA_VIDEO_COMFYUI_URL: "http://127.0.0.1:8188" }, videosDir, fetchImpl: comfy.fetchImpl });
  const started = routes["POST /video/generate"]({ body: { prompt: "waves", seconds: 3 } }, res());
  assert.equal(started.code, 202);
  const id = started.body.job.id;
  for (let i = 0; i < 200 && routes["GET /video/jobs/:id"]({ params: { id } }, res()).body.job.status !== "done"; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  const job = routes["GET /video/jobs/:id"]({ params: { id } }, res()).body.job;
  assert.equal(job.status, "done", job.error);
  const file = routes["GET /videos/:id"]({ params: { id: job.video.id } }, res()).file;
  assert.equal(fs.readFileSync(file, "utf8"), "MP4DATA");
  assert.equal(plugin.getHealth({ env: { MANA_VIDEO_COMFYUI_URL: "http://127.0.0.1:8188" } }).configured, true);
});
