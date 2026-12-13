const path = require("node:path");

function backendToolsDir(env = process.env, rootDir = path.resolve(__dirname, "../..")) {
  return path.resolve(env.MANA_BACKEND_TOOLS_DIR || path.join(rootDir, "tools"));
}

function usesUnifiedMemory(platform = process.platform, arch = process.arch) {
  return platform === "darwin" && arch === "arm64";
}

function defaultLlamaContext(env = process.env, platform = process.platform, arch = process.arch) {
  return env.LLAMA_CONTEXT || env.LLAMA_CONTEXT_CAP || (usesUnifiedMemory(platform, arch) ? "8192" : "4096");
}

module.exports = { backendToolsDir, defaultLlamaContext, usesUnifiedMemory };
