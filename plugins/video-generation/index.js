const { createComfyUiVideoBackend, createVideoStore, DEFAULT_FILES, MAX_SECONDS, MIN_SECONDS, ASPECTS } = require("./video-generation");

let store = null;
function getStore(deps = {}) {
  if (!store) store = createVideoStore({ videosDir: deps.videosDir });
  return store;
}

// MANA_VIDEO_COMFYUI_URL, falling back to the image plugin's ComfyUI if that's what it points at.
function resolveBackend(env, deps = {}) {
  const baseUrl = env.MANA_VIDEO_COMFYUI_URL
    || (env.MANA_IMAGE_BACKEND_TYPE === "comfyui" ? env.MANA_IMAGE_BACKEND_URL : "");
  if (!baseUrl) return null;
  return createComfyUiVideoBackend({
    baseUrl,
    // the fp8_scaled build is for PyTorch without CUDA 13 (int8_convrot needs cu130)
    files: { ...DEFAULT_FILES, ...(env.MANA_VIDEO_COMFYUI_UNET ? { unet: env.MANA_VIDEO_COMFYUI_UNET } : {}) },
    turbo: env.MANA_VIDEO_TURBO !== "0",
    fetchImpl: deps.fetchImpl,
  });
}

// One clip holds the GPU for minutes: wait for a lease sized for offloaded H3
// (16 GB card filled, ~12 GB RAM spill) instead of fighting chat/voice/games for it.
function exclusiveRunner(resourceCoordinator) {
  if (!resourceCoordinator) return (fn) => fn();
  return (fn) => resourceCoordinator.run({
    owner: "Video generation (MiniMax H3)", background: true, exclusive: "video-generation",
    estimate: { ramMb: 12000, vramMb: 14000, cpu: 2 }, timeoutMs: 0,
  }, fn);
}

function startVideo(input, deps, source) {
  const env = deps.env || process.env;
  const backend = resolveBackend(env, deps);
  if (!backend) {
    const error = new Error("no video backend configured -- set MANA_VIDEO_COMFYUI_URL to a ComfyUI with the MiniMax H3 weights");
    error.status = 503;
    throw error;
  }
  return getStore(deps).startJob(input, { backend, source, runExclusive: exclusiveRunner(deps.resourceCoordinator) });
}

function registerVideoGenerationRoutes(app, deps = {}) {
  const videos = getStore(deps);
  app.post("/video/generate", (req, res) => {
    try {
      return res.status(202).json({ job: startVideo(req.body || {}, deps, "manual") });
    } catch (e) {
      return res.status(e.status || 400).json({ error: e.message });
    }
  });
  app.get("/video/jobs", (req, res) => res.json({ jobs: videos.listJobs() }));
  app.get("/video/jobs/:id", (req, res) => {
    const job = videos.getJob(req.params.id);
    return job ? res.json({ job }) : res.status(404).json({ error: "job not found" });
  });
  app.post("/video/jobs/:id/cancel", (req, res) => {
    const job = videos.cancelJob(req.params.id);
    return job ? res.json({ job }) : res.status(404).json({ error: "no queued or running job with that id" });
  });
  app.get("/videos", (req, res) => res.json({ videos: videos.listVideos() }));
  app.get("/videos/:id", (req, res) => {
    const file = videos.videoPath(req.params.id);
    return file ? res.sendFile(file) : res.status(404).json({ error: "video not found" });
  });
}

const TOOL_PREFIX = "video__";
const TOOL_SCHEMAS = [
  {
    type: "function",
    function: {
      name: `${TOOL_PREFIX}generate`,
      description: `Make a short video clip with its own soundtrack (MiniMax H3, local). Takes several minutes and the whole GPU, so only offer it when the user wants a video. Always asks the user to approve first; returns a pending request, then a job id to check with ${TOOL_PREFIX}status. Describe the scene, camera, timing and the audio you want in the prompt.`,
      parameters: {
        type: "object",
        properties: {
          prompt: { type: "string", description: "What happens on screen and what it sounds like." },
          seconds: { type: "number", description: `Length, ${MIN_SECONDS}-${MAX_SECONDS} seconds (default 5).` },
          aspect: { type: "string", enum: Object.keys(ASPECTS), description: "Frame shape (default landscape)." },
        },
        required: ["prompt"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: `${TOOL_PREFIX}status`,
      description: "Check a video job by id: queued, running, done (with the video id and /videos/<id> link), error or cancelled.",
      parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    },
  },
];

// Agent tool: video__generate always goes through the approval gate.
function createVideoToolSource({ approvalGate, ...deps } = {}) {
  if (!approvalGate) throw new Error("approvalGate is required");
  approvalGate.registerExecutor("video-generate", async (payload) => startVideo(payload, deps, "agent"));
  return {
    listToolSchemas: () => TOOL_SCHEMAS,
    isKnownToolName: (name) => typeof name === "string" && name.startsWith(TOOL_PREFIX),
    async executeTool(name, args = {}) {
      if (name === `${TOOL_PREFIX}status`) {
        const job = getStore(deps).getJob(args.id);
        return JSON.stringify(job ? { status: "ok", job } : { status: "error", error: `no video job "${args.id}"` });
      }
      if (name !== `${TOOL_PREFIX}generate`) throw new Error(`unknown video tool: ${name}`);
      const payload = { prompt: args.prompt, seconds: args.seconds, aspect: args.aspect };
      try {
        const seconds = payload.seconds ?? 5;
        const outcome = await approvalGate.requestApproval("video-generate", {
          summary: `Generate a ${seconds}s ${payload.aspect || "landscape"} video with sound (uses the GPU for several minutes): ${String(payload.prompt || "").slice(0, 300)}`,
          payload,
          scanText: String(payload.prompt || ""),
        });
        return JSON.stringify(outcome);
      } catch (e) {
        return JSON.stringify({ status: "error", error: e.message || String(e) });
      }
    },
  };
}

module.exports = {
  key: "videoGeneration",
  name: "Video Generation",
  category: "Creative",
  defaultEnabled: false,
  description:
    "Make short video clips with their own soundtrack from a description or a first frame, using MiniMax H3 on your own ComfyUI (MANA_VIDEO_COMFYUI_URL). Mana can also offer one in chat, but each clip waits for your approval.",
  registerRoutes: registerVideoGenerationRoutes,
  getVideoStore: getStore,
  createVideoToolSource,
  getHealth: (deps = {}) => {
    let configured = false;
    let configError = null;
    try {
      configured = Boolean(resolveBackend(deps.env || process.env, deps));
    } catch (e) {
      configError = e.message;
    }
    return {
      status: configured ? "configured" : "unavailable",
      configured,
      message: configured
        ? "Local ComfyUI video backend configured (MiniMax H3)"
        : configError
          ? `Video backend misconfigured: ${configError}`
          : "No video backend configured -- set MANA_VIDEO_COMFYUI_URL",
    };
  },
  _resetForTests: () => {
    store = null;
  },
};
