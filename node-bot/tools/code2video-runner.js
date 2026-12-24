const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const { createVideoStore } = require("../../plugins/video-generation/video-generation");

const media = ["-v", "error", "-nostdin", "-filter_threads", "1", "-threads", "1"];
const probe = ["-v", "error", "-threads", "1", "-show_streams", "-show_format", "-of", "json", "clip.mp4"];

function validateProbe(info, expected) {
  const stream = info.streams?.[0];
  const { width, height, duration, fps } = expected;
  if (info.streams?.length !== 1 || stream.codec_type !== "video" ||
      stream.codec_name !== "h264" || stream.pix_fmt !== "yuv420p" ||
      stream.width !== width || stream.height !== height ||
      Number(stream.nb_frames) !== fps * duration ||
      !info.format?.format_name?.split(",").includes("mp4") ||
      ![stream.duration, info.format.duration].every(t => Math.abs(Number(t) - duration) <= 0.01)) {
    throw new Error("Unexpected MP4 streams, size, frame count or duration");
  }
}

function contactSheetArgs(duration, size = 240) {
  if (!Number.isFinite(duration) || duration < 1 || duration > 30) throw new Error("Invalid duration");
  return [...media, "-hwaccel", "none", "-i", "clip.mp4", "-vf",
    `fps=9/${duration},scale=${size}:${size}:force_original_aspect_ratio=decrease,tile=3x3`,
    "-frames:v", "1", "-threads", "1", "-y", "sheet.png"];
}

// Only the trusted media tools see host paths. The container receives source
// over stdin and can return exactly one bounded stream of packed RGB bytes.
async function run(command, args, { cwd, input, bytes, timeout = 30000 }) {
  const output = bytes && await fs.open(path.join(cwd, "frames.rgb"), "wx");
  try {
    const child = spawn(command, args, { cwd, windowsHide: true, env: {
      ...process.env, CUDA_VISIBLE_DEVICES: "", NVIDIA_VISIBLE_DEVICES: "void",
    } });
    let failure, count = 0, stderr = "";
    const chunks = [];
    const stop = message => {
      failure ||= new Error(message);
      child.kill("SIGKILL");
    };
    const timer = setTimeout(() => stop(command + " timeout"), timeout);
    const closed = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    }).finally(() => clearTimeout(timer));
    child.stdin.on("error", () => {}); // early exit, e.g. missing image
    child.stdin.end(input);
    child.stderr.on("data", chunk => {
      if (stderr.length < 2048) stderr += chunk.toString().slice(0, 2048);
    });
    const drain = (async () => {
      try {
        for await (const chunk of child.stdout) {
          count += chunk.length;
          if (count > (bytes || 65536)) return stop("Output limit exceeded");
          if (output) await output.writeFile(chunk);
          else chunks.push(chunk);
        }
      } catch (error) { stop(error.message); }
    })();
    const [code] = await Promise.all([closed, drain]);
    if (failure) throw failure;
    if (code !== 0) throw new Error(bytes ? "Scene failed. Check Docker, local image and script." : stderr || command + " failed");
    if (bytes && count !== bytes) throw new Error("Incorrect RGB frame length");
    return Buffer.concat(chunks).toString();
  } finally { if (output) await output.close(); }
}

async function scratch(action) {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "mana-video-"));
  try { return await action(cwd); }
  finally { await fs.rm(cwd, { recursive: true, force: true, maxRetries: 3 }); }
}

function createRunner({ store = createVideoStore(), exec = run } = {}) {
  async function render({ language, script, width, height, fps, duration, prompt }) {
    if (!["python", "node"].includes(language) || typeof script !== "string" ||
        !script.trim() || script.length > 32000 || typeof prompt !== "string" || !prompt.trim() ||
        prompt.length > 500 || ![width, height].every(n => Number.isInteger(n) && n >= 16 && n <= 1920 && !(n % 2)) ||
        !Number.isInteger(fps) || fps < 9 || fps > 30 ||
        !Number.isInteger(duration) || duration < 1 || duration > 30 ||
        width * height * duration * fps > 180000000) throw new Error("Invalid scene or frame budget");
    return scratch(async cwd => {
      const name = "mana-video-" + randomUUID();
      const runtime = language === "python" ? ["python:3.12-slim", "python", "-I", "-"] : ["node:22-slim", "node", "-"];
      try {
        await exec("docker", ["run", "--rm", "--pull=never", "--name", name, "-i",
          "--network=none", "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges",
          "--memory=256m", "--memory-swap=256m", "--cpus=1", "--pids-limit=24",
          "--user=65534:65534", "--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=16m", "-w", "/tmp",
          "--runtime=runc", "--log-driver=none", "--entrypoint=/usr/bin/timeout",
          runtime[0], "-s", "KILL", "45", ...runtime.slice(1)],
        { cwd, input: script, bytes: width * height * fps * duration * 3, timeout: 55000 });
      } catch (error) {
        await exec("docker", ["rm", "-f", name], { cwd, timeout: 5000 }).catch(() => {});
        throw error;
      }
      await exec("ffmpeg", [...media, "-f", "rawvideo", "-pixel_format", "rgb24",
        "-video_size", width + "x" + height, "-framerate", String(fps), "-i", "frames.rgb",
        "-an", "-c:v", "libx264", "-preset", "veryfast", "-threads", "1", "-pix_fmt", "yuv420p",
        "-movflags", "+faststart", "clip.mp4"], { cwd });
      validateProbe(JSON.parse(await exec("ffprobe", probe, { cwd })), { width, height, fps, duration });
      const aspect = width === height ? "square" : width > height ? "landscape" : "portrait";
      const buffer = await fs.readFile(path.join(cwd, "clip.mp4"));
      return store.save({ prompt, seconds: duration, aspect }, { buffer, ext: "mp4" });
    });
  }

  async function contactSheet(id) {
    if (typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id)) throw new Error("Invalid video id");
    const file = path.join(store.videosDir, id + ".mp4");
    if (store.videoPath(id) !== file || !(await fs.lstat(file)).isFile()) throw new Error("Unknown MP4");
    return scratch(async cwd => {
      await fs.copyFile(file, path.join(cwd, "clip.mp4"));
      const info = JSON.parse(await exec("ffprobe", probe, { cwd }));
      for (const size of [240, 92]) {
        await exec("ffmpeg", contactSheetArgs(Number(info.format.duration), size), { cwd });
        const png = await fs.readFile(path.join(cwd, "sheet.png"));
        if (png.length <= 256000) return { data: png.toString("base64") };
      }
      throw new Error("Sheet exceeds chat size limit");
    });
  }
  return { render, contactSheet };
}

module.exports = { createRunner, validateProbe, contactSheetArgs, run };
