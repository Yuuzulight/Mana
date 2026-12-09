const crypto = require("node:crypto");
const defaultFs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Readable } = require("node:stream");
const { pipeline } = require("node:stream/promises");

const { isLocalOrPrivateHost } = require("./ai/local-ai");
const { detectSystemMemoryMb, estimateModelFit, getGpu } = require("./model-management");
const { findWhisperBin, findWhisperModel } = require("./whisper-discovery");
const { readActivePointer } = require("./llama-builds");
const { extractBackendArchive } = require("./utils/backend-archive");
const { makeStaging, syncDirectory } = require("./utils/backend-installation");
const { backendToolsDir, defaultLlamaContext } = require("./utils/backend-paths");
const { bundledWhisper, copyBundledWhisper, installWhisperBuild } = require("./whisper-builds");
const { resolveBinaryName } = require("./utils/platform-adapter");

// #488: Pinned SHA-256 catalog for one-click first-run backend setup.
// Every digest and byte count below is pinned from the official Hugging Face
// (LFS oid) or GitHub Release (asset digest) metadata; downloadAndVerifyArtifact
// fails closed if a digest is missing, malformed, or mismatched.
const FIRST_RUN_CATALOG = Object.freeze([
  Object.freeze({
    id: "gguf-fast",
    kind: "gguf",
    tier: "fast",
    label: "Qwen2.5 1.5B Instruct (Q4_K_M, Fast / Low VRAM)",
    filename: "qwen2.5-1.5b-instruct-q4_k_m.gguf",
    url: "https://huggingface.co/Qwen/Qwen2.5-1.5B-Instruct-GGUF/resolve/main/qwen2.5-1.5b-instruct-q4_k_m.gguf",
    sizeBytes: 1117320736,
    sha256: "6a1a2eb6d15622bf3c96857206351ba97e1af16c30d7a74ee38970e434e9407e",
  }),
  Object.freeze({
    id: "gguf-default",
    kind: "gguf",
    tier: "default",
    label: "Qwen3 4B (Q4_K_M, Balanced Default)",
    filename: "Qwen3-4B-Q4_K_M.gguf",
    url: "https://huggingface.co/Qwen/Qwen3-4B-GGUF/resolve/bc640142c66e1fdd12af0bd68f40445458f3869b/Qwen3-4B-Q4_K_M.gguf",
    sizeBytes: 2497280256,
    sha256: "7485fe6f11af29433bc51cab58009521f205840f5b4ae3a32fa7f92e8534fdf5",
  }),
  Object.freeze({
    id: "gguf-quality",
    kind: "gguf",
    tier: "quality",
    label: "Qwen3 8B (Q4_K_M, High Quality)",
    filename: "Qwen3-8B-Q4_K_M.gguf",
    url: "https://huggingface.co/Qwen/Qwen3-8B-GGUF/resolve/7c41481f57cb95916b40956ab2f0b139b296d974/Qwen3-8B-Q4_K_M.gguf",
    sizeBytes: 5027783488,
    sha256: "d98cdcbd03e17ce47681435b5150e34c1417f50b5c0019dd560e4882c5745785",
  }),
  Object.freeze({
    id: "whisper-model-base-en",
    kind: "whisper-model",
    tier: "default",
    label: "Whisper Base English (ggml-base.en.bin)",
    filename: "ggml-base.en.bin",
    url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-base.en.bin",
    sizeBytes: 147964211,
    sha256: "a03779c86df3323075f5e796cb2ce5029f00ec8869eee3fdfb897afe36c6d002",
  }),
  Object.freeze({
    id: "whisper-model-base",
    kind: "whisper-model",
    tier: "multilingual",
    label: "Whisper Base Multilingual (ggml-base.bin)",
    filename: "ggml-base.bin",
    url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-base.bin",
    sizeBytes: 147951465,
    sha256: "60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe",
  }),
  Object.freeze({
    id: "whisper-model-turbo",
    kind: "whisper-model",
    tier: "cuda",
    label: "Whisper Large-v3-Turbo Q5_0 (CUDA Recommended)",
    filename: "ggml-large-v3-turbo-q5_0.bin",
    url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-large-v3-turbo-q5_0.bin",
    sizeBytes: 574041195,
    sha256: "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2",
  }),
  Object.freeze({
    id: "whisper-bin-cpu",
    kind: "whisper-bin",
    tier: "cpu",
    label: "whisper.cpp b5907 Windows x64 (CPU)",
    filename: "whisper-bin-x64.zip",
    url: "https://github.com/ggml-org/whisper.cpp/releases/download/b5907/whisper-bin-x64.zip",
    sizeBytes: 9168428,
    sha256: "ecca07b277d943e9b9f4712856a144b857271a6b333104e511e1988e80db582b",
  }),
  Object.freeze({
    id: "whisper-bin-win-arm64",
    kind: "whisper-bin",
    tier: "cpu",
    label: "whisper.cpp b5907 Windows ARM64 (CPU)",
    filename: "whisper-bin-win-cpu-arm64.zip",
    url: "https://github.com/ggml-org/whisper.cpp/releases/download/b5907/whisper-bin-win-cpu-arm64.zip",
    sizeBytes: 4379517,
    sha256: "4e522946827dcbc517d3cd7ee8d6cfe760e8143076924ac8513622694aa3ccfd",
  }),
  Object.freeze({
    id: "whisper-bin-cuda",
    kind: "whisper-bin",
    tier: "cuda",
    label: "whisper.cpp b5907 Windows CUDA 12.4 x64",
    filename: "whisper-bin-win-cuda-12.4.0-x64.zip",
    url: "https://github.com/ggml-org/whisper.cpp/releases/download/b5907/whisper-bin-win-cuda-12.4.0-x64.zip",
    sizeBytes: 735571214,
    sha256: "34f872ce724ca1ff0a4afca481853e5ee74250f8cb22153e499f953562846039",
  }),
]);

const VALID_INSTALL_TARGETS = new Set(["llama", "whisper-bin", "whisper-model", "gguf"]);

function codedError(message, code) {
  return Object.assign(new Error(message), { code });
}

function normalizeSha256(value) {
  if (typeof value !== "string") return null;
  let cleaned = value.trim().toLowerCase();
  if (cleaned.startsWith("sha256:")) {
    cleaned = cleaned.slice(7).trim();
  }
  return /^[0-9a-f]{64}$/.test(cleaned) ? cleaned : null;
}

function assertSafeFilename(filename) {
  if (typeof filename !== "string" || !filename.trim()) {
    throw codedError("Artifact filename is required.", "invalid_input");
  }
  const trimmed = filename.trim();
  if (
    trimmed.includes("\0") ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("..") ||
    path.posix.basename(trimmed) !== trimmed ||
    path.win32.basename(trimmed) !== trimmed
  ) {
    throw codedError(`Unsafe artifact filename: ${filename}`, "invalid_input");
  }
  return trimmed;
}

async function downloadAndVerifyArtifact({
  url,
  destDir,
  filename,
  expectedSha256,
  expectedSize,
  onProgress,
  fetchImpl = globalThis.fetch,
  fs = defaultFs,
} = {}) {
  const safeName = assertSafeFilename(filename);
  const normalizedHash = normalizeSha256(expectedSha256);
  if (!normalizedHash) {
    throw codedError(
      `Refusing to download ${safeName}: expectedSha256 is missing or malformed.`,
      "missing_hash",
    );
  }
  if (!destDir || typeof destDir !== "string") {
    throw codedError("destDir is required.", "invalid_input");
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(String(url || ""));
  } catch {
    throw codedError(`Invalid artifact URL: ${url}`, "invalid_input");
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw codedError(`Unsupported artifact URL protocol: ${parsedUrl.protocol}`, "invalid_input");
  }
  if (typeof fetchImpl !== "function") {
    throw codedError("fetch implementation is required to download artifacts.", "invalid_input");
  }

  const stagingDir = makeStaging(destDir, fs);
  const partPath = path.join(stagingDir, `${safeName}.part`);
  const finalPath = path.join(destDir, safeName);

  function checkSize(bytes) {
    if (bytes > (expectedSize || 8 * 1024 ** 3)) {
      throw codedError(`Artifact exceeded its expected size: ${safeName}.`, "hash_mismatch");
    }
  }

  try {
    if (fs.existsSync(finalPath)) {
      if (!fs.lstatSync(finalPath).isFile()) throw codedError(`Existing artifact is not a regular file: ${safeName}`, "exists");
      const hash = crypto.createHash("sha256");
      let size = 0;
      for await (const chunk of fs.createReadStream(finalPath)) {
        size += chunk.length;
        checkSize(size);
        hash.update(chunk);
        onProgress?.({ done: size, total: expectedSize, step: "Verifying existing file" });
      }
      if (hash.digest("hex") !== normalizedHash) {
        throw codedError(`Existing file has different content: ${finalPath}`, "exists");
      }
      return { ok: true, path: finalPath, filename: safeName, sizeBytes: size, sha256: normalizedHash };
    }
    const response = await fetchImpl(parsedUrl.toString(), {
      headers: { "User-Agent": "Mana" },
      signal: AbortSignal.timeout(2 * 60 * 60 * 1000),
    });
    if (!response || !response.ok) {
      throw codedError(
        `Artifact download failed for ${safeName}: HTTP ${response ? response.status : "no_response"}`,
        "download_failed",
      );
    }

    const total = Number(response.headers?.get?.("content-length")) || null;
    const hash = crypto.createHash("sha256");
    let done = 0;

    if (response.body) {
      await pipeline(
        Readable.fromWeb(response.body),
        async function* (source) {
          for await (const chunk of source) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            hash.update(buf);
            done += buf.length;
            checkSize(done);
            if (typeof onProgress === "function") {
              onProgress({
                done,
                total,
                percent: total ? Math.min(100, Math.round((done / total) * 100)) : null,
              });
            }
            yield buf;
          }
        },
        fs.createWriteStream(partPath, { flags: "wx", mode: 0o600 }),
      );
    } else if (typeof response.arrayBuffer === "function") {
      const buf = Buffer.from(await response.arrayBuffer());
      hash.update(buf);
      done = buf.length;
      checkSize(done);
      fs.writeFileSync(partPath, buf, { flag: "wx", mode: 0o600 });
      if (typeof onProgress === "function") {
        onProgress({ done, total: total || done, percent: 100 });
      }
    } else {
      throw codedError(`Artifact response for ${safeName} had no readable body.`, "download_failed");
    }

    const actualSha256 = hash.digest("hex").toLowerCase();
    if (actualSha256 !== normalizedHash) {
      throw codedError(
        `SHA-256 mismatch for ${safeName}: expected ${normalizedHash}, got ${actualSha256}.`,
        "hash_mismatch",
      );
    }

    const fd = fs.openSync(partPath, "r+");
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    // A hard link publishes the complete file atomically and fails if a user
    // or another installer created the destination in the meantime.
    fs.linkSync(partPath, finalPath);
    syncDirectory(destDir, fs);

    let sizeBytes = done;
    try {
      sizeBytes = fs.statSync(finalPath).size;
    } catch {
      // Keep streamed byte count if statSync is mocked or unavailable.
    }

    return {
      ok: true,
      path: finalPath,
      filename: safeName,
      sizeBytes,
      sha256: actualSha256,
    };
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }
}

function safeExists(filePath, fs = defaultFs) {
  try {
    return Boolean(filePath && fs.existsSync(filePath));
  } catch {
    return false;
  }
}

function safeReaddir(dir, fs = defaultFs) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function scanDirectoryBounded(
  rootDir,
  { predicate, source = "local", maxDepth = 4, maxDirs = 500, fs = defaultFs } = {},
) {
  if (!safeExists(rootDir, fs)) return [];
  const results = [];
  const stack = [{ dir: rootDir, depth: 0 }];
  let visited = 0;

  while (stack.length > 0 && visited < maxDirs) {
    const { dir, depth } = stack.pop();
    visited += 1;
    const entries = safeReaddir(dir, fs);
    for (const entry of entries) {
      if (!entry || !entry.name) continue;
      const fullPath = path.join(dir, entry.name);
      const isDir = typeof entry.isDirectory === "function" ? entry.isDirectory() : false;
      if (isDir) {
        const lower = entry.name.toLowerCase();
        if (depth >= maxDepth || lower === "node_modules" || lower === ".git" || lower === ".staging" || lower === ".builds" || lower.startsWith(".install-")) {
          continue;
        }
        stack.push({ dir: fullPath, depth: depth + 1 });
        continue;
      }
      if (!predicate || predicate(fullPath, entry.name)) {
        let sizeBytes = null;
        try {
          sizeBytes = fs.statSync(fullPath).size;
        } catch {
          // Ignore unreadable stat.
        }
        results.push({
          path: fullPath,
          name: entry.name,
          sizeBytes,
          source,
        });
      }
    }
  }
  return results;
}

function findExecutableOnPath(binaryName, env = process.env, fs = defaultFs) {
  const pathVar = env.PATH || env.Path || "";
  if (!pathVar) return null;
  for (const dir of String(pathVar).split(path.delimiter)) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    const candidate = path.join(trimmed, binaryName);
    if (safeExists(candidate, fs)) return candidate;
  }
  return null;
}

function detectLlamaServer({
  rootDir,
  env = process.env,
  llamaBuilds = null,
  fs = defaultFs,
  platform = process.platform,
  homedir = os.homedir(),
  localAppData = env.LOCALAPPDATA || (homedir ? path.join(homedir, "AppData", "Local") : ""),
} = {}) {
  const binaryName = resolveBinaryName("llama-server", platform);
  const llamaToolsDir = path.join(backendToolsDir(env, rootDir), "llama");

  // 1. Active pointer in tools/llama/active.json or llamaBuilds status
  const status = typeof llamaBuilds?.getStatus === "function" ? llamaBuilds.getStatus() : null;
  if (status?.current?.dir) {
    const bin = path.join(status.current.dir, binaryName);
    if (safeExists(bin, fs)) {
      return { path: bin, source: "llama-builds", variant: status.current.variant || null };
    }
  }

  const pointer = readActivePointer(llamaToolsDir, fs);
  if (pointer?.active) {
    const bin = path.join(pointer.active, binaryName);
    if (safeExists(bin, fs)) {
      return { path: bin, source: "active-pointer", variant: null };
    }
  }

  // 2. Explicit env overrides
  if (env.LLAMA_SERVER_BIN && safeExists(env.LLAMA_SERVER_BIN, fs)) {
    return { path: env.LLAMA_SERVER_BIN, source: "env", variant: null };
  }
  if (env.LLAMA_BIN) {
    const sibling = path.join(path.dirname(env.LLAMA_BIN), binaryName);
    if (safeExists(sibling, fs)) {
      return { path: sibling, source: "env", variant: null };
    }
  }

  // 3. tools/llama/ directory (either directly or inside llama-b* build folders)
  const directCandidates = [
    path.join(llamaToolsDir, binaryName),
    path.join(llamaToolsDir, "Release", binaryName),
  ];
  for (const candidate of directCandidates) {
    if (safeExists(candidate, fs)) {
      return { path: candidate, source: "tools", variant: null };
    }
  }
  for (const entry of safeReaddir(llamaToolsDir, fs)) {
    const isDir = typeof entry.isDirectory === "function" ? entry.isDirectory() : false;
    if (!isDir || entry.name.startsWith(".")) continue;
    const candidate = path.join(llamaToolsDir, entry.name, binaryName);
    if (safeExists(candidate, fs)) {
      return { path: candidate, source: "tools", variant: entry.name };
    }
  }

  // 4. PATH
  const onPath = findExecutableOnPath(binaryName, env, fs);
  if (onPath) {
    return { path: onPath, source: "path", variant: null };
  }

  // 5. Common install folders
  const commonDirs = [
    localAppData ? path.join(localAppData, "Programs", "llama.cpp") : "",
    homedir ? path.join(homedir, "scoop", "apps", "llama.cpp", "current") : "",
    platform === "win32" ? "C:\\Program Files\\llama.cpp" : "/usr/local/bin",
  ].filter(Boolean);
  for (const dir of commonDirs) {
    const candidate = path.join(dir, binaryName);
    if (safeExists(candidate, fs)) {
      return { path: candidate, source: "common", variant: null };
    }
  }

  return null;
}

function detectWhisperPaths({
  rootDir,
  env = process.env,
  fs = defaultFs,
  platform = process.platform,
} = {}) {
  const toolsDir = path.join(backendToolsDir(env, rootDir), "whisper");
  const cudaToolsDir = path.join(rootDir, "tools", "whisper-cuda");

  let bin = findWhisperBin({ env, fs, platform, toolsDir });
  if (!bin && safeExists(cudaToolsDir, fs)) {
    bin = findWhisperBin({ env, fs, platform, toolsDir: cudaToolsDir });
  }
  if (!bin) {
    bin =
      findExecutableOnPath(resolveBinaryName("whisper-cli", platform), env, fs) ||
      findExecutableOnPath(resolveBinaryName("whisper", platform), env, fs);
  }

  const language = env.WHISPER_LANGUAGE || "en";
  let model = findWhisperModel({ env, fs, toolsDir, language });
  if (!model && safeExists(cudaToolsDir, fs)) {
    model = findWhisperModel({ env, fs, toolsDir: cudaToolsDir, language });
  }

  return { bin, model };
}

function getRecommendedLlamaVariant(gpu, platform = process.platform, arch = process.arch, tier) {
  if (!["x64", "arm64"].includes(arch)) return { variant: null, buildVariant: null };
  if (platform === "darwin") return { variant: "metal", buildVariant: `bin-macos-${arch}` };
  const accelerator = tier || (gpu?.cuda ? "cuda" : gpu && !gpu.sharedMemory ? "vulkan" : "cpu");
  if (platform === "win32") {
    const variant = accelerator === "cuda" && arch === "x64" ? "cuda" : accelerator === "vulkan" ? "vulkan" : "cpu";
    const build = variant === "cuda" ? "cuda-12.4" : variant;
    return { variant, buildVariant: `bin-win-${build}-${arch}` };
  }
  if (platform === "linux") {
    const variant = accelerator === "cpu" ? "cpu" : "vulkan";
    return { variant, buildVariant: `bin-ubuntu-${variant === "vulkan" ? "vulkan-" : ""}${arch}` };
  }
  return { variant: null, buildVariant: null };
}

function pickCatalogEntry({
  target, tier, modelId, gpu, env = process.env, platform = process.platform, arch = process.arch,
} = {}) {
  if (target === "whisper-bin" && platform === "darwin") {
    const entry = bundledWhisper(env, platform, arch);
    return entry && (!modelId || modelId === entry.id) ? entry : null;
  }
  if (target === "whisper-bin") {
    if (platform !== "win32") return null;
    if (arch === "arm64") {
      const entry = FIRST_RUN_CATALOG.find((entry) => entry.id === "whisper-bin-win-arm64");
      return !modelId || modelId === entry.id ? entry : null;
    }
    if (arch !== "x64" || modelId === "whisper-bin-win-arm64") return null;
  }
  if (modelId) {
    const byId = FIRST_RUN_CATALOG.find((entry) => entry.id === modelId);
    if (byId?.kind === target) return byId;
    throw codedError(`Unknown catalog modelId: ${modelId}`, "invalid_input");
  }

  if (target === "gguf") {
    const wantedTier = String(tier || "default").toLowerCase();
    return (
      FIRST_RUN_CATALOG.find((entry) => entry.kind === "gguf" && entry.tier === wantedTier) ||
      FIRST_RUN_CATALOG.find((entry) => entry.id === "gguf-default")
    );
  }

  if (target === "whisper-model") {
    if (tier) {
      const byTier = FIRST_RUN_CATALOG.find(
        (entry) => entry.kind === "whisper-model" && entry.tier === String(tier).toLowerCase(),
      );
      if (byTier) return byTier;
    }
    if (gpu?.cuda) {
      return FIRST_RUN_CATALOG.find((entry) => entry.id === "whisper-model-turbo");
    }
    const language = String(env.WHISPER_LANGUAGE || (platform === "darwin" && arch === "arm64" ? "auto" : "en")).toLowerCase();
    if (language !== "en" || (platform === "darwin" && arch === "arm64")) {
      return FIRST_RUN_CATALOG.find((entry) => entry.id === "whisper-model-base");
    }
    return FIRST_RUN_CATALOG.find((entry) => entry.id === "whisper-model-base-en");
  }

  if (target === "whisper-bin") {
    if (tier) {
      const byTier = FIRST_RUN_CATALOG.find(
        (entry) => entry.kind === "whisper-bin" && entry.tier === String(tier).toLowerCase(),
      );
      if (byTier) return byTier;
    }
    return gpu?.cuda
      ? FIRST_RUN_CATALOG.find((entry) => entry.id === "whisper-bin-cuda")
      : FIRST_RUN_CATALOG.find((entry) => entry.id === "whisper-bin-cpu");
  }

  return null;
}

async function probeLocalEndpoint(url, { fetchImpl = globalThis.fetch, timeoutMs = 250 } = {}) {
  if (typeof fetchImpl !== "function") return { running: false };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, { method: "GET", signal: controller.signal });
    if (!response.ok) return { running: false };
    const data = await response.json().catch(() => null);
    const models = Array.isArray(data?.data)
      ? data.data.map((m) => m?.id).filter(Boolean)
      : Array.isArray(data?.models)
        ? data.models.map((m) => m?.name || m?.model).filter(Boolean)
        : [];
    return { running: true, models };
  } catch {
    return { running: false };
  } finally {
    clearTimeout(timer);
  }
}

async function detectExternalBackends({
  env = process.env,
  fs = defaultFs,
  homedir = os.homedir(),
  localAppData = env.LOCALAPPDATA || (homedir ? path.join(homedir, "AppData", "Local") : ""),
  appData = env.APPDATA || (homedir ? path.join(homedir, "AppData", "Roaming") : ""),
  fetchImpl = globalThis.fetch,
  probeExternalPorts = process.env.NODE_ENV !== "test" && !process.env.NODE_TEST_CONTEXT,
} = {}) {
  const candidates = [
    {
      id: "ollama",
      label: "Ollama",
      kind: "openai_compatible",
      baseUrl: "http://127.0.0.1:11434/v1",
      probeUrl: "http://127.0.0.1:11434/v1/models",
      paths: [
        homedir ? path.join(homedir, ".ollama") : "",
        localAppData ? path.join(localAppData, "Programs", "Ollama", "ollama.exe") : "",
      ],
    },
    {
      id: "lmstudio",
      label: "LM Studio",
      kind: "openai_compatible",
      baseUrl: "http://127.0.0.1:1234/v1",
      probeUrl: "http://127.0.0.1:1234/v1/models",
      paths: [
        homedir ? path.join(homedir, ".lmstudio") : "",
        homedir ? path.join(homedir, ".cache", "lm-studio") : "",
        localAppData ? path.join(localAppData, "LM-Studio") : "",
      ],
    },
    {
      id: "jan",
      label: "Jan",
      kind: "openai_compatible",
      baseUrl: "http://127.0.0.1:1337/v1",
      probeUrl: "http://127.0.0.1:1337/v1/models",
      paths: [
        homedir ? path.join(homedir, "jan") : "",
        appData ? path.join(appData, "Jan") : "",
      ],
    },
    {
      id: "comfyui",
      label: "ComfyUI",
      kind: "image_gen",
      baseUrl: "http://127.0.0.1:8188",
      probeUrl: "http://127.0.0.1:8188/system_stats",
      paths: [
        env.MANA_COMFYUI_DIR || "",
        env.COMFYUI_DIR || "",
        homedir ? path.join(homedir, "ComfyUI") : "",
        "C:\\ComfyUI",
        "D:\\ComfyUI",
      ],
    },
  ];

  const probes = await Promise.all(
    candidates.map(async (item) => {
      const detectedPath = item.paths.find((p) => p && safeExists(p, fs)) || null;
      const probe = probeExternalPorts
        ? await probeLocalEndpoint(item.probeUrl, { fetchImpl })
        : { running: false };
      return {
        id: item.id,
        label: item.label,
        kind: item.kind,
        baseUrl: item.baseUrl,
        installed: Boolean(detectedPath || probe.running),
        running: Boolean(probe.running),
        detectedPath,
        models: probe.models || [],
      };
    }),
  );

  return probes;
}

function getGgufSearchDirectories({
  rootDir,
  env = process.env,
  homedir = os.homedir(),
  localAppData = env.LOCALAPPDATA || (homedir ? path.join(homedir, "AppData", "Local") : ""),
  userModelsDir = null,
} = {}) {
  const dirs = [
    { dir: path.join(backendToolsDir(env, rootDir), "llama"), source: "Mana tools/llama" },
    userModelsDir
      ? { dir: userModelsDir, source: "Mana Models" }
      : env.MANA_MODELS_DIR
        ? { dir: env.MANA_MODELS_DIR, source: "Mana Models" }
        : localAppData
          ? { dir: path.join(localAppData, "Mana", "models"), source: "Mana Models" }
          : null,
    homedir ? { dir: path.join(homedir, ".lmstudio", "models"), source: "LM Studio" } : null,
    homedir ? { dir: path.join(homedir, ".cache", "lm-studio", "models"), source: "LM Studio" } : null,
    homedir ? { dir: path.join(homedir, "jan", "models"), source: "Jan" } : null,
    homedir ? { dir: path.join(homedir, ".ollama", "models"), source: "Ollama" } : null,
    homedir ? { dir: path.join(homedir, "Downloads"), source: "Downloads" } : null,
  ].filter(Boolean);

  const seen = new Set();
  const deduped = [];
  for (const entry of dirs) {
    if (!entry.dir) continue;
    const key = path.resolve(entry.dir).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(entry);
  }
  return deduped;
}

function formatOfferFromCatalog(entry, targetOverride = null) {
  if (!entry) return null;
  return {
    target: targetOverride || entry.kind,
    id: entry.id,
    kind: entry.kind,
    tier: entry.tier,
    label: entry.label,
    filename: entry.filename,
    url: entry.url,
    sizeBytes: entry.sizeBytes,
    sha256: entry.sha256,
    digestAvailable: Boolean(normalizeSha256(entry.sha256)),
  };
}

async function detectLocalBackends({
  rootDir = path.resolve(__dirname, ".."),
  env = process.env,
  doctor = null,
  modelManagement = null,
  llamaBuilds = null,
  fs = defaultFs,
  platform = process.platform,
  homedir = os.homedir(),
  localAppData = env.LOCALAPPDATA || (homedir ? path.join(homedir, "AppData", "Local") : ""),
  appData = env.APPDATA || (homedir ? path.join(homedir, "AppData", "Roaming") : ""),
  userModelsDir = null,
  gpu: injectedGpu = undefined,
  arch = process.arch,
  language,
  fetchImpl = globalThis.fetch,
  probeExternalPorts,
} = {}) {
  const appleSilicon = platform === "darwin" && arch === "arm64";
  const gpu = injectedGpu !== undefined ? injectedGpu : appleSilicon
    ? { vendor: "apple", name: "Apple Silicon Metal", sharedMemory: true }
    : getGpu();
  const modelStatus = typeof modelManagement?.getModelStatus === "function"
    ? modelManagement.getModelStatus()
    : null;
  const recommendation =
    modelStatus?.recommendation ||
    (typeof modelManagement?.getRecommendedModelProfile === "function"
      ? modelManagement.getRecommendedModelProfile()
      : {
          profile: gpu?.cuda && gpu.vramMb >= 8192 ? "quality" : gpu?.cuda && gpu.vramMb >= 5120 ? "default" : "fast",
          label: "Default chat",
          reason: "Hardware-based fallback recommendation.",
          detected: { vramMb: gpu?.vramMb ?? null, ramMb: detectSystemMemoryMb() },
        });

  const vramMb = recommendation?.detected?.vramMb ?? gpu?.vramMb ?? null;
  const ramMb = recommendation?.detected?.ramMb ?? detectSystemMemoryMb();
  const recommendedTier = appleSilicon ? "default" : recommendation?.profile || "default";
  const { variant: recommendedLlamaVariant, buildVariant: recommendedLlamaBuildVariant } =
    getRecommendedLlamaVariant(gpu, platform, arch);

  // 1. llama.cpp detection + GitHub release offer if missing
  const llamaFound = detectLlamaServer({
    rootDir,
    env,
    llamaBuilds,
    fs,
    platform,
    homedir,
    localAppData,
  });

  let llamaOffer = null;
  if (!llamaFound && recommendedLlamaBuildVariant) {
    let releaseInfo = null;
    let checkError = null;
    if (typeof llamaBuilds?.checkVariant === "function") {
      try {
        releaseInfo = (await llamaBuilds.checkVariant(recommendedLlamaBuildVariant))?.latest || null;
      } catch (e) {
        checkError = e.message;
      }
    }
    const assets = Array.isArray(releaseInfo?.assets) ? releaseInfo.assets : [];
    const totalSize = assets.reduce((sum, a) => sum + (Number(a.size) || 0), 0);
    const primaryAsset = assets[0] || null;
    llamaOffer = {
      target: "llama",
      id: `llama-${recommendedLlamaVariant}`,
      kind: "llama",
      tier: recommendedLlamaVariant,
      variant: recommendedLlamaVariant,
      buildVariant: recommendedLlamaBuildVariant,
      tag: releaseInfo?.tag || null,
      build: releaseInfo?.build || null,
      label: `llama.cpp ${releaseInfo?.tag || "latest"} (${recommendedLlamaVariant.toUpperCase()})`,
      filename: primaryAsset?.name || null,
      url: primaryAsset?.url || null,
      sizeBytes: totalSize || null,
      sha256: normalizeSha256(primaryAsset?.digest || "") || null,
      assets,
      digestAvailable: Boolean(releaseInfo?.digestAvailable),
      ...(checkError ? { checkError } : {}),
    };
  }

  // 2. Whisper binary + model detection
  const whisper = detectWhisperPaths({
    rootDir, env: language ? { ...env, WHISPER_LANGUAGE: language } : env, fs, platform,
  });
  const whisperBinOffer = whisper.bin
    ? null
    : formatOfferFromCatalog(pickCatalogEntry({ target: "whisper-bin", gpu, env, platform, arch }), "whisper-bin");
  const whisperModelOffer = whisper.model
    ? null
    : formatOfferFromCatalog(pickCatalogEntry({ target: "whisper-model", gpu, env, platform, arch }), "whisper-model");

  // 3. GGUF detection across configured path, tools/llama, and common local AI directories
  const configuredModelPath =
    (modelStatus?.selectedModelPath && safeExists(modelStatus.selectedModelPath, fs)
      ? modelStatus.selectedModelPath
      : null) ||
    (env.LLAMA_MODEL && safeExists(env.LLAMA_MODEL, fs) ? env.LLAMA_MODEL : null);

  const searchDirs = getGgufSearchDirectories({
    rootDir,
    env,
    homedir,
    localAppData,
    userModelsDir,
  });

  const detectedModels = [];
  const seenModelPaths = new Set();
  for (const { dir, source } of searchDirs) {
    const found = scanDirectoryBounded(dir, {
      source,
      maxDepth: 4,
      maxDirs: 500,
      fs,
      predicate: (fullPath, name) =>
        name.toLowerCase().endsWith(".gguf") && !name.toLowerCase().includes("mmproj"),
    });
    for (const item of found) {
      const key = path.resolve(item.path).toLowerCase();
      if (seenModelPaths.has(key)) continue;
      seenModelPaths.add(key);
      detectedModels.push({
        ...item,
        fit: estimateModelFit({ sizeBytes: item.sizeBytes, vramMb, ramMb }),
      });
    }
  }

  const llamaToolsDir = path.resolve(path.join(backendToolsDir(env, rootDir), "llama")).toLowerCase();
  const inManaTools = detectedModels.filter((m) =>
    path.resolve(m.path).toLowerCase().startsWith(llamaToolsDir),
  );
  const externalGgufs = detectedModels.filter(
    (m) => !path.resolve(m.path).toLowerCase().startsWith(llamaToolsDir),
  );

  const brainReady = modelStatus?.brain?.type === "openai_compatible" && Boolean(modelStatus?.brain?.model);
  const ggufInstalled = Boolean(configuredModelPath || inManaTools.length > 0 || brainReady);
  const recommendedGgufEntry = pickCatalogEntry({ target: "gguf", tier: recommendedTier, gpu, env });
  const ggufOffer = ggufInstalled ? null : formatOfferFromCatalog(recommendedGgufEntry, "gguf");

  const bestDetectedModel =
    externalGgufs.find((m) => m.fit === "fits") ||
    externalGgufs.find((m) => m.fit !== "wont_fit") ||
    externalGgufs[0] ||
    detectedModels.find((m) => m.fit === "fits") ||
    detectedModels[0] ||
    null;

  // 4. External local AI runtimes (Ollama, LM Studio, Jan, ComfyUI)
  const externalBackends = await detectExternalBackends({
    env,
    fs,
    homedir,
    localAppData,
    appData,
    fetchImpl,
    probeExternalPorts,
  });

  const doctorReport =
    typeof doctor?.runDoctor === "function" ? await Promise.resolve(doctor.runDoctor()).catch(() => null) : null;

  const missingOffers = [
    llamaOffer,
    ggufOffer,
    whisperBinOffer,
    whisperModelOffer,
  ].filter(Boolean);

  return {
    hardware: {
      gpu: gpu
        ? {
            vendor: gpu.vendor || null,
            name: gpu.name || null,
            vramMb: gpu.vramMb ?? null,
            cuda: Boolean(gpu.cuda),
            sharedMemory: Boolean(gpu.sharedMemory),
          }
        : null,
      ramMb,
      platform,
      arch,
      ...(appleSilicon ? { contextTokens: Number(defaultLlamaContext(env, platform, arch)) } : {}),
      recommendedTier,
      recommendedReason: appleSilicon ? "Metal shares memory with macOS and other apps." : recommendation?.reason || null,
      recommendedLlamaVariant,
      recommendedLlamaBuildVariant,
    },
    backends: {
      llama: {
        id: "llama",
        label: "llama.cpp",
        installed: Boolean(llamaFound),
        status: llamaFound ? "ready" : "missing",
        path: llamaFound?.path || null,
        source: llamaFound?.source || null,
        variant: llamaFound?.variant || recommendedLlamaVariant,
        offer: llamaOffer,
      },
      gguf: {
        id: "gguf",
        label: "Chat GGUF Model",
        installed: ggufInstalled,
        status: ggufInstalled ? "ready" : externalGgufs.length > 0 ? "detected" : "missing",
        path: configuredModelPath || inManaTools[0]?.path || null,
        configuredPath: configuredModelPath,
        detectedCount: detectedModels.length,
        recommendedTier,
        offer: ggufOffer,
        ...(appleSilicon && (ggufOffer || path.basename(configuredModelPath || "") === recommendedGgufEntry.filename) &&
          ramMb >= 16 * 1024
          ? { qualityOffer: formatOfferFromCatalog(pickCatalogEntry({ target: "gguf", tier: "quality" }), "gguf") }
          : {}),
        bestDetected: bestDetectedModel,
      },
      whisper: {
        id: "whisper",
        label: "Whisper Speech-to-Text",
        installed: Boolean(whisper.bin && whisper.model),
        status: whisper.bin && whisper.model ? "ready" : whisper.bin || whisper.model ? "partial" : "missing",
        binInstalled: Boolean(whisper.bin),
        binPath: whisper.bin || null,
        modelInstalled: Boolean(whisper.model),
        modelPath: whisper.model || null,
        binOffer: whisperBinOffer,
        modelOffer: whisperModelOffer,
      },
    },
    detectedModels,
    externalBackends,
    offers: missingOffers,
    catalog: FIRST_RUN_CATALOG,
    ...(doctorReport ? { doctorSummary: doctorReport.summary } : {}),
  };
}

function pathHasTraversal(rawPath) {
  const value = String(rawPath || "");
  if (!value || value.includes("\0")) return true;
  const parts = value.split(/[\\/]+/);
  return parts.includes("..");
}

function createFirstRunSetup(options = {}) {
  const rootDir = options.rootDir || path.resolve(__dirname, "..");
  const env = options.env || process.env;
  const fs = options.fs || defaultFs;
  const fetchImpl = options.fetchImpl || options.fetch || globalThis.fetch;
  const extractArchive = options.extractZip || extractBackendArchive;
  const modelManagement = options.modelManagement || null;
  const llamaBuilds = options.llamaBuilds || null;
  const doctor = options.doctor || null;
  const platform = options.platform || process.platform;
  const arch = options.arch || process.arch;
  const appleSilicon = platform === "darwin" && arch === "arm64";
  const toolsDir = backendToolsDir(env, rootDir);
  const homedir = options.homedir || os.homedir();
  const localAppData = options.localAppData || env.LOCALAPPDATA || (homedir ? path.join(homedir, "AppData", "Local") : "");
  const appData = options.appData || env.APPDATA || (homedir ? path.join(homedir, "AppData", "Roaming") : "");
  const userModelsDir = options.userModelsDir || null;

  const activeJobs = new Map();
  const inFlightTargets = new Set();

  function getProgress() {
    const out = {};
    for (const [target, job] of activeJobs.entries()) {
      out[target] = { ...job };
    }
    return out;
  }

  function setJobProgress(target, partial) {
    const existing = activeJobs.get(target) || { target };
    activeJobs.set(target, { ...existing, ...partial });
  }

  async function detect() {
    const report = await detectLocalBackends({
      rootDir,
      env,
      doctor,
      modelManagement,
      llamaBuilds,
      fs,
      platform,
      arch,
      language: options.getWhisperLanguage?.(),
      homedir,
      localAppData,
      appData,
      userModelsDir,
      gpu: options.gpu,
      fetchImpl,
      probeExternalPorts: options.probeExternalPorts,
    });
    return {
      ...report,
      activeInstalls: getProgress(),
    };
  }

  async function install({ target, tier, modelId } = {}) {
    const normalizedTarget = String(target || "").trim().toLowerCase();
    if (!VALID_INSTALL_TARGETS.has(normalizedTarget)) {
      throw codedError(
        `Unsupported install target "${target}". Expected one of: llama, whisper-bin, whisper-model, gguf.`,
        "invalid_input",
      );
    }
    if (inFlightTargets.has(normalizedTarget)) {
      throw codedError(`An install for ${normalizedTarget} is already running.`, "busy");
    }

    inFlightTargets.add(normalizedTarget);
    const startedAt = new Date().toISOString();
    setJobProgress(normalizedTarget, {
      target: normalizedTarget,
      state: "running",
      step: "Starting",
      doneBytes: 0,
      totalBytes: null,
      percent: 0,
      error: null,
      startedAt,
      completedAt: null,
      result: null,
    });

    const onProgress = (prog = {}) => {
      setJobProgress(normalizedTarget, {
        state: "running",
        step: prog.step || "Downloading",
        doneBytes: prog.done ?? 0,
        totalBytes: prog.total ?? null,
        percent: prog.percent ?? (prog.total ? Math.min(100, Math.round(((prog.done || 0) / prog.total) * 100)) : null),
      });
    };

    try {
      const gpu = options.gpu !== undefined ? options.gpu : getGpu();
      let result;

      if (normalizedTarget === "llama") {
        const variantRaw = String(tier || "").trim().toLowerCase();
        const buildVariant = variantRaw.startsWith("bin-")
          ? variantRaw
          : getRecommendedLlamaVariant(gpu, platform, arch, variantRaw).buildVariant;
        if (!buildVariant) throw codedError("No llama.cpp build for this platform.", "invalid_variant");

        if (typeof llamaBuilds?.installVariant === "function") {
          result = await llamaBuilds.installVariant(buildVariant, { onProgress });
        } else if (typeof llamaBuilds?.install === "function") {
          result = await llamaBuilds.install({ variant: buildVariant, onProgress });
        } else if (typeof llamaBuilds?.startUpdate === "function") {
          result = await llamaBuilds.startUpdate();
        } else {
          throw codedError("llamaBuilds manager is not configured.", "not_configured");
        }
      } else if (normalizedTarget === "gguf") {
        const recTier =
          tier ||
          (!appleSilicon && typeof modelManagement?.getRecommendedModelProfile === "function"
            ? modelManagement.getRecommendedModelProfile().profile
            : "default");
        const entry = pickCatalogEntry({ target: "gguf", tier: recTier, modelId, gpu, env });
        const destDir = options.ggufDestDir || path.join(toolsDir, "llama", "gguf-models");
        setJobProgress(normalizedTarget, {
          id: entry.id,
          filename: entry.filename,
          label: entry.label,
          totalBytes: entry.sizeBytes,
          step: `Downloading ${entry.filename}`,
        });
        const selectedModel = () => modelManagement?.getModelStatus?.().selectedModelPath;
        const previousModel = selectedModel();
        const downloaded = await downloadAndVerifyArtifact({
          url: entry.url,
          destDir,
          filename: entry.filename,
          expectedSha256: entry.sha256,
          expectedSize: entry.sizeBytes,
          onProgress,
          fetchImpl,
          fs,
        });
        if (typeof modelManagement?.setModelPath === "function" && selectedModel() === previousModel) {
          modelManagement.setModelPath(downloaded.path);
        }
        result = { ...downloaded, target: "gguf", modelId: entry.id, tier: entry.tier };
      } else if (normalizedTarget === "whisper-model") {
        const entry = pickCatalogEntry({ target: "whisper-model", tier, modelId, gpu, env, platform, arch });
        const destDir = options.whisperModelsDir || path.join(toolsDir, "whisper", "models");
        setJobProgress(normalizedTarget, {
          id: entry.id,
          filename: entry.filename,
          label: entry.label,
          totalBytes: entry.sizeBytes,
          step: `Downloading ${entry.filename}`,
        });
        const downloaded = await downloadAndVerifyArtifact({
          url: entry.url,
          destDir,
          filename: entry.filename,
          expectedSha256: entry.sha256,
          expectedSize: entry.sizeBytes,
          onProgress,
          fetchImpl,
          fs,
        });
        result = { ...downloaded, target: "whisper-model", modelId: entry.id, tier: entry.tier };
      } else if (normalizedTarget === "whisper-bin") {
        const entry = pickCatalogEntry({ target: "whisper-bin", tier, modelId, gpu, env, platform, arch });
        if (!entry) throw codedError("No verified whisper.cpp CLI is available for this platform.", "not_found");
        const dir = options.whisperDir || path.join(toolsDir, "whisper");
        setJobProgress(normalizedTarget, {
          id: entry.id, filename: entry.filename, label: entry.label, totalBytes: entry.sizeBytes,
        });
        const installed = await installWhisperBuild({
          dir, entry, platform, extract: extractArchive, run: options.runWhisper, onProgress,
          copyVerified: async (staging) => {
            if (entry.archive) return copyBundledWhisper(entry, staging);
            return (await downloadAndVerifyArtifact({
              url: entry.url, destDir: staging, filename: entry.filename,
              expectedSha256: entry.sha256, expectedSize: entry.sizeBytes, onProgress, fetchImpl, fs,
            })).path;
          },
        });
        result = { ok: true, ...installed, target: "whisper-bin", modelId: entry.id, tier: entry.tier, sha256: entry.sha256 };
      }

      setJobProgress(normalizedTarget, {
        state: "done",
        step: "Completed",
        percent: 100,
        error: null,
        completedAt: new Date().toISOString(),
        result,
      });
      return result;
    } catch (error) {
      setJobProgress(normalizedTarget, {
        state: "failed",
        step: "Failed",
        error: error?.message || String(error),
        completedAt: new Date().toISOString(),
      });
      throw error;
    } finally {
      inFlightTargets.delete(normalizedTarget);
    }
  }

  async function configureDetected({ kind, path: targetPath, provider, baseUrl, model } = {}) {
    const inferredKind = kind || (baseUrl ? "openai_compatible" : "gguf");

    if (inferredKind === "gguf") {
      if (typeof targetPath !== "string" || !targetPath.trim()) {
        throw codedError("A model file path is required.", "invalid_input");
      }
      if (pathHasTraversal(targetPath)) {
        throw codedError("Path traversal segments ('..') are not allowed.", "invalid_input");
      }
      const resolved = path.resolve(targetPath.trim());
      if (!resolved.toLowerCase().endsWith(".gguf")) {
        throw codedError("Detected model path must point to a .gguf file.", "invalid_input");
      }
      if (!safeExists(resolved, fs)) {
        throw codedError(`Model file not found: ${resolved}`, "not_found");
      }
      try {
        const stat = fs.statSync(resolved);
        if (typeof stat?.isFile === "function" && !stat.isFile()) {
          throw codedError(`Model path is not a file: ${resolved}`, "invalid_input");
        }
      } catch (e) {
        if (e.code === "invalid_input") throw e;
        throw codedError(`Could not inspect model file: ${resolved}`, "not_found");
      }

      if (typeof modelManagement?.setModelPath !== "function") {
        throw codedError("modelManagement is not configured.", "not_configured");
      }
      const modelStatus = modelManagement.setModelPath(resolved);
      return {
        ok: true,
        kind: "gguf",
        path: resolved,
        modelStatus,
      };
    }

    if (inferredKind === "openai_compatible" || inferredKind === "external") {
      if (typeof baseUrl !== "string" || !baseUrl.trim()) {
        throw codedError("baseUrl is required for external backend configuration.", "invalid_input");
      }
      let parsed;
      try {
        parsed = new URL(baseUrl.trim());
      } catch {
        throw codedError(`Invalid baseUrl: ${baseUrl}`, "invalid_input");
      }
      if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !isLocalOrPrivateHost(parsed.hostname)) {
        throw codedError("configure-detected only allows local/private OpenAI-compatible URLs.", "invalid_input");
      }
      if (typeof modelManagement?.setBrainSettings !== "function") {
        throw codedError("modelManagement is not configured.", "not_configured");
      }
      let cleanBaseUrl = parsed.toString();
      while (cleanBaseUrl.endsWith("/")) {
        cleanBaseUrl = cleanBaseUrl.slice(0, -1);
      }
      const modelStatus = modelManagement.setBrainSettings({
        type: "openai_compatible",
        baseUrl: cleanBaseUrl,
        ...(model ? { model: String(model) } : {}),
      });
      return {
        ok: true,
        kind: "openai_compatible",
        provider: provider || null,
        baseUrl: parsed.toString(),
        model: model || null,
        modelStatus,
      };
    }

    throw codedError(`Unsupported configure-detected kind: ${inferredKind}`, "invalid_input");
  }

  return {
    detect,
    getProgress,
    install,
    configureDetected,
  };
}

module.exports = {
  FIRST_RUN_CATALOG,
  VALID_INSTALL_TARGETS,
  assertSafeFilename,
  createFirstRunSetup,
  detectExternalBackends,
  detectLlamaServer,
  detectLocalBackends,
  detectWhisperPaths,
  downloadAndVerifyArtifact,
  getGgufSearchDirectories,
  getRecommendedLlamaVariant,
  normalizeSha256,
  pickCatalogEntry,
  scanDirectoryBounded,
};
