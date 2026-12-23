const defaultFs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn: defaultSpawn } = require("node:child_process");
const { createOnDemandProcess } = require("../utils/on-demand-process");

// #619: whisper.cpp's whisper-server, kept loaded between requests
// (utils/on-demand-process.js, like the reranker) so a transcription
// doesn't pay whisper-cli's process start and model load every time --
// live partials have to land before the end-of-turn silence runs out.
// Installed next to whisper-cli (WHISPER_BIN's directory). transcribe()
// returns null whenever the server can't be used, and the caller then
// runs whisper-cli as before.
const REQUEST_TIMEOUT_MS = 30 * 1000;
const IDLE_MS = 60 * 60 * 1000;

function createWhisperServer(options = {}) {
  const env = options.env || process.env;
  const fs = options.fs || defaultFs;
  const fetchImpl = options.fetch || globalThis.fetch;
  // whisper-discovery's lookups: whisper-cli's path and the model's.
  const findCliBin = options.findCliBin;
  const findModel = options.findModel;
  // The whisper-cli settings from server.js, so both give the same text.
  // threads() is read at each start: fewer while a game is running.
  // language() too: Settings > Voice can switch it to "auto" (#926).
  const { threads, language, beamSize, noSpeechThreshold } = options;
  const spawnImpl = options.spawn || defaultSpawn;
  let startedThreads = null;
  let startedLanguage = null;

  const server = createOnDemandProcess({
    resourceCoordinator: options.resourceCoordinator,
    resourceEstimate: () => {
      const ramMb = Math.ceil(fs.statSync(findModel()).size / 1048576 * 2);
      const cuda = fs.existsSync(path.join(path.dirname(serverBin()), 'ggml-cuda.dll'));
      return { ramMb, vramMb: cuda ? ramMb : 0 };
    },
    cpuAlternative: () => ({ ramMb: Math.ceil(fs.statSync(findModel()).size / 1048576 * 2) }),
    name: "whisper-server",
    healthUrl: () => `${baseUrl()}/health`,
    command: (mode) => {
      const bin = serverBin();
      startedThreads = threads();
      startedLanguage = language();
      return {
        bin,
        args: [
          "-m", findModel(),
          "--host", "127.0.0.1",
          "--port", String(port()),
          "-t", String(startedThreads),
          "-l", String(startedLanguage),
          "-bs", String(beamSize),
          // whisper-cli's default; whisper-server's is 2.
          "-bo", "5",
          "-nth", String(noSpeechThreshold),
          "--carry-initial-prompt",
          ...(mode === 'cpu' ? ['--no-gpu'] : []),
        ],
        options: { cwd: path.dirname(bin) },
      };
    },
    idleMs: () => IDLE_MS,
    spawn: (bin, args, spawnOptions) => belowNormal(spawnImpl(bin, args, spawnOptions)),
    fetch: fetchImpl,
    sleep: options.sleep,
  });

  // A request in flight, and the model reload that follows each one (on
  // the CPU build, see reloadsAfterEachRequest).
  let busy = false;
  let reset = Promise.resolve();

  function port() {
    return Number(env.WHISPER_SERVER_PORT || 8093);
  }

  function baseUrl() {
    return `http://127.0.0.1:${port()}`;
  }

  function serverBin() {
    const cli = findCliBin();
    return env.WHISPER_SERVER_BIN || (cli && path.join(path.dirname(cli), `whisper-server${path.extname(cli)}`));
  }

  function isEnabled() {
    // Never spawn from test runs -- same guard as the reranker/embedder.
    if (env.NODE_ENV === "test" || env.NODE_TEST_CONTEXT) return false;
    const bin = serverBin();
    return Boolean(bin && findModel() && fs.existsSync(bin));
  }

  // #993: the drift that the reload in transcribe() fixes is the CPU
  // build's. Over 288-432 back-to-back requests per run, the CPU build
  // without reloads changed the text of 59 of 144 clip/prompt pairs, the
  // CUDA build none (turbo and base, -l en and auto). So the CUDA build
  // (ggml-cuda.dll next to whisper-server) skips the reload, ~650 ms with
  // turbo. MANA_WHISPER_RELOAD=1/0 forces it either way.
  function reloadsAfterEachRequest() {
    if (env.MANA_WHISPER_RELOAD) return env.MANA_WHISPER_RELOAD !== "0";
    return !fs.existsSync(path.join(path.dirname(serverBin()), "ggml-cuda.dll"));
  }

  // The transcript, or null (not installed, failed to start, request
  // failed, or another request is in flight -- whisper-server runs one at
  // a time, and whisper-cli runs alongside it like it always has).
  async function transcribe(filePath, { prompt, temperature }) {
    let status;
    if (busy || !isEnabled()) return null;
    busy = true;
    try {
      await reset;
      // A game started or stopped, or the language changed, since this
      // server was launched: restart it with the right settings (~0.25 s).
      if (startedThreads !== null && (startedThreads !== threads() || startedLanguage !== language())) server.stop();
      return await server.use(async () => {
      server.touch();
      const form = new FormData();
      form.append("file", new Blob([await fs.promises.readFile(filePath)]), path.basename(filePath));
      form.append("response_format", "json");
      form.append("language", language());
      form.append("prompt", String(prompt));
      form.append("temperature", String(temperature));
      const resp = await fetchImpl(`${baseUrl()}/inference`, {
        method: "POST",
        body: form,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      status = resp.status;
      if (!resp.ok) {
        await resp.body?.cancel();
        throw new Error("inference failed");
      }
      const body = await resp.json();
      if (typeof body?.text !== "string") throw new TypeError("invalid inference response");
      // whisper-server keeps decoder state between requests: measured, the
      // same clip transcribed twice came back different the second time
      // ("(singing in foreign language)"). Reloading the model (~200 ms,
      // after this transcript is on its way) makes every request match a
      // fresh whisper-cli run; the next request waits for it.
      if (reloadsAfterEachRequest()) {
        const load = new FormData();
        load.append("model", findModel());
        reset = server.use(async () => {
          const response = await fetchImpl(`${baseUrl()}/load`, {
          method: "POST",
          body: load,
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          });
          await response.arrayBuffer?.();
          if (!response.ok) throw new Error('Whisper decoder reload failed');
        }, { owner: 'Whisper decoder reload', priority: 0, estimate: { cpu: threads() } }).catch(() => {});
      }
      // One line per segment; a segment can end mid-word ("Genki\nami").
      return body.text.replace(/\n/g, "").trim();
      }, { owner: 'Voice transcription', priority: 0, estimate: { cpu: threads() } });
    } catch (e) {
      // Restarted fresh on next use rather than trusted: it may be wedged,
      // or still working on a request that timed out.
      server.stop();
      if (e?.code === 'RESOURCE_WAIT_TIMEOUT') throw e;
      // JSON parse errors can include private response bytes in their message.
      const name = ["SyntaxError", "TypeError", "AbortError", "TimeoutError"].includes(e?.name) ? e.name : "Error";
      const http = Number.isInteger(status) && status >= 100 && status <= 599 ? ` HTTP ${status}` : "";
      console.warn(`whisper-server unavailable, using whisper-cli: ${name}${http}`);
      return null;
    } finally {
      busy = false;
    }
  }

  return { transcribe };
}

// Lets a game (and Discord) have the CPU first: whisper only slows down
// while they actually need the cores.
function belowNormal(child) {
  try {
    if (child?.pid) os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
  } catch (e) {}
  return child;
}

module.exports = { createWhisperServer, belowNormal };
