// #315: text/image-to-video with native audio, via MiniMax H3 on a local
// ComfyUI (0.30+ ships the H3 nodes). Separate from image-generation: the
// graph, node types and output (MP4 + audio, minutes per clip) differ too
// much to share its backend.
// On a 32 GB RAM / 16 GB VRAM PC, start ComfyUI with
// `--reserve-vram 2 --fast-disk --disable-pinned-memory`: without them the
// two models (~20 + ~15 GB) are held in RAM and it runs out before step 1.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { setTimeout: sleep } = require("node:timers/promises");
const { assertValidBackendUrl } = require("../image-generation/image-generation");

const DEFAULT_VIDEOS_DIR = path.join(__dirname, "..", "..", "node-bot", "data", "videos");
const MAX_PROMPT_CHARS = 4000;
const MIN_SECONDS = 2;
const MAX_SECONDS = 15; // H3 is trained on ~5-15s; longer is untested upstream
const DEFAULT_SECONDS = 5;
const FPS = 24;
// H3 renders on a 768-short-edge canvas (ComfyUI adapts other sizes to it).
const ASPECTS = { landscape: [1344, 768], portrait: [768, 1344], square: [1024, 1024] };
const DEFAULT_MAX_VIDEOS = 30;
const DEFAULT_MAX_BYTES = 4 * 1024 ** 3;
const DEFAULT_TIMEOUT_MS = 60 * 60 * 1000; // offloaded 21 GB model: minutes per clip, not seconds
const DEFAULT_STALL_MS = 10 * 60 * 1000; // no step/node event for our prompt this long = treat the render as hung

// Files from ComfyUI's own "Image to Video (MiniMax H3)" template.
const DEFAULT_FILES = {
  unet: "minimax_h3_fl2va_pruned_int8_convrot.safetensors",
  clip: "qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors",
  videoVae: "minimax_h3_video_vae_fp16.safetensors",
  audioVae: "minimax_h3_audio_vae_fp32.safetensors",
  turboLora: "minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors",
};
const SAVE_NODE_ID = "16";

// Same frame math as the template: seconds -> frames, snapped up to H3's 17k+5 grid.
function framesForSeconds(seconds) {
  const n = Math.max(5, Math.round(seconds * FPS));
  return n + ((5 - (n % 17)) % 17 + 17) % 17;
}

function normalizeRequest(input = {}) {
  const prompt = String(input.prompt || "").trim().slice(0, MAX_PROMPT_CHARS);
  if (!prompt) throw new Error("prompt is required");
  const seconds = input.seconds == null ? DEFAULT_SECONDS : Number(input.seconds);
  if (!Number.isFinite(seconds) || seconds < MIN_SECONDS || seconds > MAX_SECONDS) {
    throw new Error(`seconds must be between ${MIN_SECONDS} and ${MAX_SECONDS}`);
  }
  const aspect = input.aspect || "landscape";
  if (!ASPECTS[aspect]) throw new Error(`aspect must be one of: ${Object.keys(ASPECTS).join(", ")}`);
  const firstFrameBase64 = input.firstFrameBase64 ? String(input.firstFrameBase64).replace(/^data:image\/\w+;base64,/, "") : null;
  return { prompt, seconds, aspect, firstFrameBase64 };
}

// ComfyUI API-format graph mirroring the template (8-step Turbo LoRA when turbo, else 20 steps).
function buildH3Graph({ prompt, seconds, aspect, seed, firstFrameName = null, turbo = true, files = DEFAULT_FILES }) {
  const [width, height] = ASPECTS[aspect];
  const model = turbo ? ["2", 0] : ["1", 0];
  const graph = {
    1: { class_type: "UNETLoader", inputs: { unet_name: files.unet, weight_dtype: "default" } },
    3: { class_type: "CLIPLoader", inputs: { clip_name: files.clip, type: "minimax", device: "default" } },
    4: { class_type: "VAELoader", inputs: { vae_name: files.videoVae } },
    5: { class_type: "VAELoader", inputs: { vae_name: files.audioVae } },
    6: {
      class_type: "MiniMaxH3ImageToVideo",
      inputs: { clip: ["3", 0], vae: ["4", 0], prompt, width, height, length: framesForSeconds(seconds) },
    },
    7: { class_type: "RandomNoise", inputs: { noise_seed: seed } },
    8: { class_type: "KSamplerSelect", inputs: { sampler_name: "res_multistep" } },
    9: { class_type: "BasicScheduler", inputs: { model, scheduler: "simple", steps: turbo ? 8 : 20, denoise: 1 } },
    11: { class_type: "BasicGuider", inputs: { model, conditioning: ["6", 0] } },
    12: {
      class_type: "SamplerCustomAdvanced",
      inputs: { noise: ["7", 0], guider: ["11", 0], sampler: ["8", 0], sigmas: ["9", 0], latent_image: ["6", 1] },
    },
    13: { class_type: "VAEDecode", inputs: { samples: ["12", 0], vae: ["4", 0] } },
    14: { class_type: "VAEDecodeAudio", inputs: { samples: ["12", 0], vae: ["5", 0] } },
    15: { class_type: "CreateVideo", inputs: { images: ["13", 0], audio: ["14", 0], fps: FPS, bit_depth: 8, color_space: "sRGB" } },
    [SAVE_NODE_ID]: { class_type: "SaveVideo", inputs: { video: ["15", 0], filename_prefix: "mana/video", format: "mp4" } },
  };
  if (turbo) {
    graph[2] = { class_type: "LoraLoaderModelOnly", inputs: { model: ["1", 0], lora_name: files.turboLora, strength_model: 1 } };
  }
  if (firstFrameName) {
    graph[10] = { class_type: "LoadImage", inputs: { image: firstFrameName } };
    graph[6].inputs.first_frame = ["10", 0];
  }
  return graph;
}

function comfyError(status) {
  for (const [name, data] of Array.isArray(status?.messages) ? status.messages : []) {
    if (name === "execution_error" && data?.exception_message) return data.exception_message;
  }
  return JSON.stringify(status || {});
}

// Returns ({prompt, seconds, aspect, firstFrameBase64}) => Promise<{buffer, ext}>.
function createComfyUiVideoBackend({
  baseUrl, files = DEFAULT_FILES, turbo = true, timeoutMs = DEFAULT_TIMEOUT_MS,
  pollIntervalMs = 2000, fetchImpl = fetch,
  stallMs = DEFAULT_STALL_MS, WebSocketImpl = globalThis.WebSocket,
} = {}) {
  const origin = assertValidBackendUrl(baseUrl).origin;

  // ComfyUI only reports step progress over its WebSocket. `last` is the time of
  // the latest event for our prompt (null until it starts), so a render that
  // stops moving -- e.g. the GPU hung, as in the first #315 test -- is caught.
  function watchProgress(clientId) {
    const state = { promptId: null, last: null, close: () => {} };
    if (!WebSocketImpl) return state;
    try {
      const ws = new WebSocketImpl(`${origin.replace(/^http/, "ws")}/ws?clientId=${clientId}`);
      ws.onmessage = (event) => {
        try {
          const { data } = JSON.parse(String(event.data));
          if (data?.prompt_id && data.prompt_id === state.promptId) state.last = Date.now();
        } catch { /* binary preview frames */ }
      };
      ws.onerror = () => {};
      state.close = () => { try { ws.close(); } catch { /* already closed */ } };
    } catch { /* no progress watch; the overall timeout still applies */ }
    return state;
  }

  // Best effort: drop it from the queue if waiting, interrupt it if running.
  async function stopPrompt(promptId) {
    const post = (route, body) => fetchImpl(`${origin}${route}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    }).catch(() => {});
    await post("/queue", { delete: [promptId] });
    await post("/interrupt", { prompt_id: promptId });
  }

  async function uploadImage(base64) {
    const form = new FormData();
    form.append("image", new Blob([Buffer.from(base64, "base64")], { type: "image/png" }), `mana-first-frame-${crypto.randomUUID()}.png`);
    form.append("overwrite", "true");
    const res = await fetchImpl(`${origin}/upload/image`, { method: "POST", body: form });
    if (!res.ok) throw new Error(`ComfyUI image upload failed: ${res.status}`);
    const body = await res.json();
    return body.subfolder ? `${body.subfolder}/${body.name}` : body.name;
  }

  async function waitForOutputs(promptId, signal, progress) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new Error("video generation cancelled");
      if (progress.last && Date.now() - progress.last > stallMs) {
        throw new Error(`ComfyUI made no progress for ${Math.round(stallMs / 60000)} min (the GPU may be hung); render stopped`);
      }
      const res = await fetchImpl(`${origin}/history/${promptId}`);
      if (res.ok) {
        const entry = (await res.json())[promptId];
        if (entry?.status?.status_str === "error") throw new Error(`ComfyUI execution failed: ${comfyError(entry.status)}`);
        if (entry?.outputs && Object.keys(entry.outputs).length) return entry.outputs;
      }
      await sleep(pollIntervalMs);
    }
    throw new Error(`ComfyUI video generation timed out after ${Math.round(timeoutMs / 60000)} min`);
  }

  return async function backend({ prompt, seconds, aspect, firstFrameBase64 }, { signal } = {}) {
    const firstFrameName = firstFrameBase64 ? await uploadImage(firstFrameBase64) : null;
    const graph = buildH3Graph({ prompt, seconds, aspect, firstFrameName, turbo, files, seed: crypto.randomInt(0, 2 ** 47) });
    const clientId = crypto.randomUUID();
    const progress = watchProgress(clientId);
    let outputs;
    try {
      const queued = await fetchImpl(`${origin}/prompt`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: graph, client_id: clientId }),
      });
      if (!queued.ok) throw new Error(`ComfyUI queue request failed: ${queued.status} ${await queued.text().catch(() => "")}`.trim());
      const { prompt_id: promptId } = await queued.json();
      if (!promptId) throw new Error("ComfyUI did not return a prompt_id");
      progress.promptId = promptId;
      try {
        outputs = await waitForOutputs(promptId, signal, progress);
      } catch (err) {
        await stopPrompt(promptId); // cancelled, stalled or timed out: free the GPU too
        throw err;
      }
    } finally {
      progress.close();
    }
    const file = outputs[SAVE_NODE_ID]?.images?.[0];
    if (!file) throw new Error("ComfyUI reported no output video");
    const params = new URLSearchParams({ filename: file.filename, subfolder: file.subfolder || "", type: file.type || "output" });
    const view = await fetchImpl(`${origin}/view?${params}`);
    if (!view.ok) throw new Error(`ComfyUI video fetch failed: ${view.status}`);
    return { buffer: Buffer.from(await view.arrayBuffer()), ext: path.extname(file.filename).slice(1) || "mp4" };
  };
}

// Videos on disk ({id}.mp4 + {id}.json) and an in-memory job list. Jobs run
// one at a time; `runExclusive` lets the caller wrap each in a GPU lease.
function createVideoStore({ videosDir = DEFAULT_VIDEOS_DIR, maxVideos = DEFAULT_MAX_VIDEOS, maxBytes = DEFAULT_MAX_BYTES, now = Date.now } = {}) {
  const jobs = new Map();
  let chain = Promise.resolve();

  function listVideos() {
    if (!fs.existsSync(videosDir)) return [];
    return fs.readdirSync(videosDir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => { try { return JSON.parse(fs.readFileSync(path.join(videosDir, f), "utf8")); } catch { return null; } })
      .filter(Boolean)
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  function videoPath(id) {
    const meta = /^[\w-]+$/.test(String(id)) && listVideos().find((v) => v.id === id);
    return meta ? path.join(videosDir, meta.file) : null;
  }

  // Oldest first, until both the count and the byte budget fit.
  function prune() {
    const videos = listVideos();
    let total = videos.reduce((sum, v) => sum + (v.bytes || 0), 0);
    for (const v of videos.slice().reverse()) {
      if (videos.length <= maxVideos && total <= maxBytes) break;
      for (const f of [v.file, `${v.id}.json`]) fs.rmSync(path.join(videosDir, f), { force: true });
      videos.splice(videos.indexOf(v), 1);
      total -= v.bytes || 0;
    }
  }

  function save(request, { buffer, ext }) {
    fs.mkdirSync(videosDir, { recursive: true });
    const id = crypto.randomUUID();
    const meta = { id, file: `${id}.${ext}`, prompt: request.prompt, seconds: request.seconds, aspect: request.aspect,
      imageToVideo: Boolean(request.firstFrameBase64), bytes: buffer.length, createdAt: now() };
    fs.writeFileSync(path.join(videosDir, meta.file), buffer);
    fs.writeFileSync(path.join(videosDir, `${id}.json`), JSON.stringify(meta, null, 2));
    prune();
    return meta;
  }

  function publicJob(job) {
    const { controller, request, ...rest } = job;
    return { ...rest, prompt: request.prompt, seconds: request.seconds, aspect: request.aspect };
  }

  // options.backend: (request, {signal}) => Promise<{buffer, ext}>; options.runExclusive: (fn) => Promise.
  function startJob(input, { backend, runExclusive = (fn) => fn(), source = "manual" } = {}) {
    if (typeof backend !== "function") throw new Error("no video backend is configured");
    const request = normalizeRequest(input);
    const job = { id: crypto.randomUUID(), status: "queued", source, createdAt: now(), request, controller: new AbortController() };
    jobs.set(job.id, job);
    chain = chain.then(async () => {
      if (job.status === "cancelled") return;
      try {
        await runExclusive(async () => {
          job.status = "running";
          job.startedAt = now();
          job.video = save(request, await backend(request, { signal: job.controller.signal }));
          job.status = "done";
        });
      } catch (e) {
        job.status = job.controller.signal.aborted ? "cancelled" : "error";
        job.error = e.message || String(e);
      } finally {
        job.finishedAt = now();
      }
    });
    return publicJob(job);
  }

  function cancelJob(id) {
    const job = jobs.get(id);
    if (!job || !["queued", "running"].includes(job.status)) return null;
    if (job.status === "queued") job.status = "cancelled";
    job.controller.abort();
    return publicJob(job);
  }

  return {
    videosDir,
    save,
    startJob,
    cancelJob,
    getJob: (id) => (jobs.has(id) ? publicJob(jobs.get(id)) : null),
    listJobs: () => [...jobs.values()].map(publicJob).reverse(),
    listVideos,
    videoPath,
    idle: () => chain,
  };
}

module.exports = {
  ASPECTS, DEFAULT_FILES, DEFAULT_SECONDS, MAX_SECONDS, MIN_SECONDS, MAX_PROMPT_CHARS,
  framesForSeconds, normalizeRequest, buildH3Graph, createComfyUiVideoBackend, createVideoStore,
};
