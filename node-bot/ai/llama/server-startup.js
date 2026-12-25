const { aetherEstimate, ownsAetherListener } = require("./aether-server");

function createServerStartup(context) {
  // Factories are constructed before their late-bound dependencies are ready.
  const shutdownSignal = () => (context.state.shutdown ??= new AbortController()).signal;

  async function startServer(...args) {
    const shutdown = shutdownSignal();
    shutdown.throwIfAborted();
    const pending = context.state.pendingStarts ??= new Set();
    const job = launch(...args);
    pending.add(job);
    try { return await job; }
    finally { pending.delete(job); }
  }

function serverPort() {
    return Number(context.env.LLAMA_SERVER_PORT || 8090);
  }

  // Native fetch aborts both the request and response stream. Also detach
  // callers from injected transports or body readers that ignore the signal.
  async function untilShutdown(operation) {
    const shutdown = shutdownSignal();
    shutdown.throwIfAborted();
    const cancelled = Promise.withResolvers();
    const abort = () => cancelled.reject(shutdown.reason);
    shutdown.addEventListener("abort", abort, { once: true });
    try {
      return await Promise.race([cancelled.promise, operation()]);
    } finally {
      shutdown.removeEventListener("abort", abort);
      shutdown.throwIfAborted();
    }
  }

  function probeHealth(port) {
    const shutdown = shutdownSignal();
    return untilShutdown(async () => {
      try {
        const resp = await context.fetchImpl(`http://127.0.0.1:${port}/health`, { signal: shutdown, ...(context.env.MANA_AETHER_KV ? { redirect: "error" } : {}) });
        // This probe uses only the status. Release even a stalled body.
        resp?.body?.cancel?.()?.catch(() => {});
        return Boolean(resp?.ok);
      } catch {
        return false;
      }
    });
  }

  async function isHealthy(port, child = context.state.child) {
    if (!await probeHealth(port)) return false;
    if (!context.env.MANA_AETHER_KV) return true;
    const pid = child?.pid;
    let owned = false;
    if (Number.isSafeInteger(pid) && pid > 0) {
      try {
        owned = await untilShutdown(() => (context.ownsAetherListener || ownsAetherListener)(pid, port));
      } catch {
        shutdownSignal().throwIfAborted();
      }
    }
    if (owned === true && context.state.child === child && child.pid === pid &&
        child.exitCode == null && child.signalCode == null) return true;
    if (child && context.state.child === child) {
      context.stop();
      await context.state.stopping;
    }
    throw new Error("Cannot verify Aether listener ownership on port " + port);
  }

  function getRunningModelPath(port) {
    const shutdown = shutdownSignal();
    return untilShutdown(async () => {
      try {
        const resp = await context.fetchImpl(`http://127.0.0.1:${port}/props`, { signal: shutdown });
        if (!resp?.ok || shutdown.aborted) {
          resp?.body?.cancel?.()?.catch(() => {});
          return null;
        }
        const props = await resp.json();
        return props?.model_path ? String(props.model_path) : null;
      } catch {
        return null;
      }
    });
  }

function sameModelPath(a, b) {
    if (!a || !b) return false;
    try {
      return context.path.resolve(a).toLowerCase() === context.path.resolve(b).toLowerCase();
    } catch (e) {
      return String(a).toLowerCase() === String(b).toLowerCase();
    }
  }

async function launch(model, mmproj = null, profile = null, signal = null) {
    const shutdown = shutdownSignal();
    context.state.lastStartBin = null;
    context.state.ctx = context.configuredContext();
    const bin = context.env.MANA_AETHER_KV ? context.env.LLAMA_SERVER_BIN : context.findLlamaServerBin();
    context.state.lastStartBin = bin;
    const port = serverPort();
    // A just-stopped server holds the port until it has really exited; a
    // new one spawned before that fails to bind, which #693 would count
    // against the build.
    const stopped = await context.state.stopping;
    shutdown.throwIfAborted();
    if (context.resourceCoordinator && stopped === false) {
      const error = new Error('Previous llama-server has not exited; its resources and port remain reserved.');
      error.code = 'RESOURCE_CLEANUP_FAILED';
      throw error;
    }
    if (signal?.aborted && context.state.busy <= 1) signal.throwIfAborted();

    // If something already answers on the target port (e.g. a server left
    // over from a previous backend run), adopt it when it serves the same
    // model instead of failing to bind.
    if (await probeHealth(port)) {
      // The model path alone cannot attest to the active KV format.
      if (context.env.MANA_AETHER_KV) throw new Error("Aether requires a free server port");
      const runningModel = await getRunningModelPath(port);
      shutdown.throwIfAborted();
      if (sameModelPath(runningModel, model)) {
        context.state.child = null;
        context.state.model = model;
        context.state.mmproj = mmproj;
        context.state.port = port;
        console.log(
          `Adopted existing llama-server on port ${port} (model: ${model})`,
        );
        context.registerExit();
        return;
      }
      throw new Error(
        `Port ${port} is already in use by another llama-server (model: ${runningModel || "unknown"}). Set LLAMA_SERVER_PORT to a free port.`,
      );
    }

    shutdown.throwIfAborted();
    const args = context.buildServerArgs(model, port, mmproj, profile, bin);
    let lease;
    if (context.resourceCoordinator) {
      const aether = !!context.env.MANA_AETHER_KV;
      let cacheIndex = -1, cache = 0, memory, cpuOnly;
      let streaming;
      if (aether) {
        const budget = flag => {
          const i = args.indexOf(flag);
          return i < 0 ? NaN : Number(args[i + 1]);
        };
        streaming = aetherEstimate(budget("--vram-budget-mb"), budget("--ram-budget-mb"));
      } else {
        const footprints = [context.estimateLoadFootprintMb(model)];
        if (mmproj) footprints.push(context.estimateLoadFootprintMb(mmproj));
        const draft = args.indexOf('--spec-draft-model');
        if (draft >= 0) footprints.push(context.estimateLoadFootprintMb(args[draft + 1]));
        const adapters = args.indexOf('--lora-scaled');
        if (adapters >= 0) for (const spec of args[adapters + 1].split(',')) footprints.push(context.estimateLoadFootprintMb(spec.replace(/:[0-9.]+$/, '')));
        const footprint = footprints.reduce((sum, value) => sum + value, 0);
        cacheIndex = args.indexOf('--cache-ram');
        cache = cacheIndex >= 0 ? Number(args[cacheIndex + 1]) : 8192;
        if (footprints.some(value => !Number.isFinite(value) || value <= 0) || !Number.isFinite(cache) || cache < 0) {
          const error = new Error('Resource coordination requires known model files and a bounded host prompt cache.');
          error.code = 'RESOURCE_ESTIMATE_REQUIRED';
          throw error;
        }
        const contextIndex = args.indexOf('-c');
        const totalContext = contextIndex >= 0 ? Number(args[contextIndex + 1]) : context.state.ctx;
        memory = Math.ceil((footprint + context.kvCacheMb(totalContext) * (draft >= 0 ? 2 : 1)) * 1.2);
        cpuOnly = args.includes('-ngl') && Number(args[args.indexOf('-ngl') + 1]) === 0;
      }
      const request = context.resourceRequest;
      const reserve = (hostCache, timeoutMs) => context.resourceCoordinator.acquire({ owner: `Chat model: ${context.path.basename(model)}`, kind: 'residency',
        estimate: streaming || { ramMb: memory + hostCache, vramMb: cpuOnly ? 0 : memory },
        cpuAlternative: !aether && !cpuOnly && !mmproj && context.supportsFlag(bin, '--device') ? { ramMb: memory + hostCache } : null,
        background: !!request.background, signal: signal ? AbortSignal.any([signal, shutdown]) : shutdown, cancelled: request.cancelled,
        timeoutMs,
        onWait: request.onWait || (event => console.log(`[resources] ${event.reason}`)),
        evictIdle: async () => {
          if (context.state.resourceExecuting || context.state.starting || !context.state.child) return false;
          context.stop();
          return await context.state.stopping;
        },
      });
      try {
        lease = await reserve(cache, request.background ? 1000 : 5000);
      } catch (error) {
        if (request.background || cacheIndex < 0 || cache <= 0 || error?.code !== 'RESOURCE_WAIT_TIMEOUT'
          || !error.message.startsWith('Waiting for ramMb:')) throw error;
        shutdown.throwIfAborted();
        signal?.throwIfAborted();
        // The optional host prompt cache can be disabled without reducing the
        // context window or changing the model. Re-admit the smaller request.
        args[cacheIndex + 1] = '0';
        lease = await reserve(0, 3000);
      }
      if (lease.mode === 'cpu' && aether) {
        lease.release();
        throw new Error("Aether CUDA launch cannot use a CPU lease");
      }
      if (lease.mode === 'cpu') {
        const ngl = args.indexOf('-ngl');
        if (ngl >= 0) args[ngl + 1] = '0';
        if (args.includes('--spec-draft-ngl')) args[args.indexOf('--spec-draft-ngl') + 1] = '0';
        if (context.supportsFlag(bin, '--device')) args.push('--device', 'none');
        if (!args.includes('--no-kv-offload')) args.push('--no-kv-offload');
      }
    }
    console.log("Starting llama-server:", bin, args.join(" "));
    let child;
    try {
      if (signal?.aborted && context.state.busy <= 1) signal.throwIfAborted();
      shutdown.throwIfAborted();
      child = context.spawn(bin, args, {
      // bin always names a Windows llama-server.exe -- path.win32 so this
      // resolves the same way regardless of which OS Node itself is
      // running on (bin can come straight from LLAMA_SERVER_BIN unchanged).
      cwd: context.path.win32.dirname(bin),
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
      env: { ...context.buildServerEnv(), ...(lease?.mode === 'cpu' ? { CUDA_VISIBLE_DEVICES: '-1' } : {}) },
    }); } catch (error) { lease?.release(); throw error; }
    lease?.attachProcess(child);
    context.state.resourceLease = lease;

    let stderrTail = "";
    let exited = false;
    if (child.stderr && typeof child.stderr.on === "function") {
      child.stderr.on("data", (chunk) => {
        stderrTail = (stderrTail + String(chunk)).slice(-4000);
      });
    }
    child.on("error", () => {
      exited = true;
    });
    child.on("exit", (code) => {
      exited = true;
      if (context.state.child === child) {
        context.state.child = null;
        context.state.model = null;
        context.state.mmproj = null;
        context.state.port = null;
        console.warn(`llama-server exited unexpectedly (code ${code})`);
      }
    });

    context.state.child = child;
    context.state.port = port;

    const timeoutMs = Number(context.env.LLAMA_SERVER_STARTUP_TIMEOUT_MS || 180000);
    const startedWaitingAt = context.nowMs();
    for (;;) {
      shutdown.throwIfAborted();
      if (signal?.aborted && context.state.busy <= 1) {
        context.stop();
        await context.state.stopping;
        signal.throwIfAborted();
      }
      if (exited) {
        context.stop();
        throw new Error(
          `llama-server exited during startup: ${stderrTail.slice(-1000)}`,
        );
      }
      if (await isHealthy(port, child)) {
        break;
      }
      if (context.nowMs() - startedWaitingAt > timeoutMs) {
        context.stop();
        throw new Error(
          `llama-server did not become healthy within ${timeoutMs}ms: ${stderrTail.slice(-1000)}`,
        );
      }
      await untilShutdown(() => context.sleep(750, null, { signal: shutdown }));
    }

    shutdown.throwIfAborted();
    function checkChild() {
      if (!context.env.MANA_AETHER_KV) return;
      if (exited || context.state.child !== child || child.exitCode != null || child.signalCode != null) {
        if (context.state.child === child) context.stop();
        throw new Error("Aether exited during readiness verification");
      }
    }
    checkChild();
    context.state.model = model;
    context.state.mmproj = mmproj;
    await untilShutdown(() => context.refreshLoraAdapters(shutdown));
    shutdown.throwIfAborted();
    checkChild();
    context.registerExit();
    console.log(
      `llama-server ready on port ${port} (model: ${model}${mmproj ? `, mmproj: ${mmproj}` : ""})`,
    );
  }

// #666: cooldown after the Nth consecutive failed start of one model.
  function startCooldownMs(failureCount) {
    return Math.min(
      Number(context.env.LLAMA_SERVER_RETRY_COOLDOWN_MS || 300000),
      5000 * 3 ** (failureCount - 1),
    );
  }

// profile only affects which flags a *new* start gets (see PROFILE_TUNING
  // above) -- if the same model+mmproj is already running and healthy, that
  // process keeps whatever flags it started with, even if called again
  // under a different profile label. This only matters when two profiles'
  // fallback lists resolve to the same actual file (rare; today's coding
  // profile's own primary model is distinct from the others'), and forcing
  // a restart on a profile-label-only change would undo the "don't restart
  // for no reason" debounce/adoption logic below for a cosmetic difference.
  // onWait (#666) is called whenever this call is about to wait on a
  // (re)start, so a chat turn can tell the user it's waking up.
  async function ensureServerConfig(model, mmproj = null, profile = null, onWait = null, signal = null) {
    const shutdown = shutdownSignal();
    shutdown.throwIfAborted();
    signal?.throwIfAborted();
    // After a failed start (missing binary, port conflict, out of memory),
    // don't re-pay the startup wait on every reply; let the llama-cli
    // fallback serve until the cooldown expires. #666: per model, and it
    // backs off -- 5s after the first failure, x3 per repeat, capped at
    // LLAMA_SERVER_RETRY_COOLDOWN_MS -- so a transient failure no longer
    // locks the model out for five minutes.
    const failure = context.state.startFailures.get(model);
    if (failure) {
      const retryAfterMs = failure.at + startCooldownMs(failure.count) - context.nowMs();
      if (retryAfterMs > 0) {
        const error = new Error(
          "llama-server recently failed to start; retry cooldown active",
        );
        error.retryAfterMs = retryAfterMs;
        throw error;
      }
    }

    if (context.state.starting) {
      if (onWait) onWait();
      const starting = context.state.starting;
      let cancelWait;
      try {
        if (signal) {
          const cancelled = new Promise((_, reject) => {
            cancelWait = () => reject(signal.reason);
            signal.addEventListener('abort', cancelWait, { once: true });
            if (signal.aborted) cancelWait();
          });
          await Promise.race([starting, cancelled]);
        } else {
          await starting;
        }
      } catch (e) {
        shutdown.throwIfAborted();
        signal?.throwIfAborted();
        // Previous start failed; fall through and retry below.
      } finally {
        if (cancelWait) signal.removeEventListener('abort', cancelWait);
      }
    }

    if (
      context.state.model === model &&
      (context.state.mmproj || null) === (mmproj || null) &&
      context.state.ctx === context.configuredContext() &&
      context.state.port &&
      (await isHealthy(context.state.port))
    ) {
      shutdown.throwIfAborted();
      return;
    }

    shutdown.throwIfAborted();
    // Live run (2026-09-29): a call that got past the checks above while
    // another one was already restarting started a second server; the one
    // that lost the state.child slot kept running untracked, so idle
    // shutdown had nothing to kill. From here to `state.starting =` is
    // synchronous, so re-checking once is enough.
    if (context.state.starting) {
      return ensureServerConfig(model, mmproj, profile, onWait, signal);
    }

    const isRunning = Boolean(context.state.child || context.state.port);
    if (
      isRunning &&
      context.state.model &&
      context.state.model !== model &&
      context.swapDebounceMs > 0 &&
      // #889: swaps to or from the gaming model are never skipped.
      ![model, context.state.model].includes(context.env.MANA_GAMING_LLAMA_MODEL) &&
      context.state.loadedAt !== null &&
      context.nowMs() - context.state.loadedAt < context.swapDebounceMs
    ) {
      // A different requested model bypasses the same-model readiness check.
      if (context.env.MANA_AETHER_KV) {
        const { child, port } = context.state;
        if (!child || !port || !await isHealthy(port, child)) {
          throw new Error("Cannot reuse unhealthy Aether server during swap debounce");
        }
        shutdown.throwIfAborted();
        signal?.throwIfAborted();
        if (context.state.starting || context.state.child !== child || context.state.port !== port) {
          throw new Error("Aether server changed during swap debounce");
        }
      }
      console.log(
        `llama-server: swap to ${model} debounced (current model loaded ${context.nowMs() - context.state.loadedAt}ms ago, ` +
          `window ${context.swapDebounceMs}ms); serving from ${context.state.model} instead`,
      );
      return;
    }

    // The shared coordinator queues contention and offers CPU execution. The
    // old independent preflight remains for runtimes without that coordinator.
    if (!context.resourceCoordinator) context.assertVramForSwap(model, mmproj);

    if (onWait) onWait();
    const swapStartedAt = context.nowMs();
    if (isRunning) {
      if (context.state.model && context.state.model !== model) {
        console.log(
          `llama-server: switching model ${context.state.model} -> ${model}`,
        );
      }
      context.stop(); // startServer() waits for the exit
    }

    signal?.throwIfAborted();
    shutdown.throwIfAborted();
    context.state.loading = { model, since: context.nowMs() };
    context.state.starting = startServer(model, mmproj, profile, signal);
    try {
      await context.state.starting;
      shutdown.throwIfAborted();
      context.state.startFailures.delete(model);
      context.state.loadedAt = context.nowMs();
      // #693: only a process this runtime spawned proves the new build
      // works -- an adopted server may still be the old one.
      if (context.state.child) {
        settleBuild(null);
      }
      if (isRunning) {
        context.state.lastSwapMs = context.state.loadedAt - swapStartedAt;
        context.logPerf("llama-server-swap", swapStartedAt);
        // Issue #320: visibility only -- logged, not gated on. Lets a real
        // swap's actual post-load headroom be compared against
        // assertVramForSwap's pre-load estimate above.
        const postSwapUsage = context.detectGpuVramUsage();
        const vramNote = postSwapUsage
          ? `, ${postSwapUsage.freeMb}MB VRAM free`
          : "";
        console.log(`llama-server: swap completed in ${context.state.lastSwapMs}ms${vramNote}`);
      }
    } catch (e) {
      shutdown.throwIfAborted();
      if (signal?.aborted) throw signal.reason;
      if (e?.code?.startsWith('RESOURCE_')) throw e;
      const count = (context.state.startFailures.get(model)?.count || 0) + 1;
      context.state.startFailures.set(model, { at: context.nowMs(), count });
      e.retryAfterMs = startCooldownMs(count);
      // #693: an update-installed build that won't start is swapped back
      // to the previous one; skip the retry cooldown so the next reply
      // starts on it straight away instead of falling back to llama-cli.
      if (settleBuild(e)) {
        context.state.startFailures.clear();
        e.retryAfterMs = 0;
      }
      throw e;
    } finally {
      context.state.starting = null;
      context.state.loading = null;
    }
  }

// Returns true when the pointer was rolled back. Pointer I/O problems are
  // logged, never allowed to change how a start succeeded or failed.
  function settleBuild(startError) {
    if (context.env.MANA_AETHER_KV || !context.state.lastStartBin) return false;
    try {
      const next = context.settleActiveBuild(context.toolsDir, context.fs, context.path.win32.dirname(context.state.lastStartBin), startError);
      if (next && startError) {
        console.warn(
          `llama-server failed to start on updated build ${next.lastRollback.from}; ` +
            `rolled back to ${next.lastRollback.to}. Reason: ${next.lastRollback.reason}`,
        );
        return true;
      }
    } catch (pointerError) {
      console.warn(`llama-server: could not update tools/llama/active.json: ${pointerError.message}`);
    }
    return false;
  }

// #872: images = the turn's attached images, if any. The first image turn
  // restarts the chat server with its mmproj; later turns keep it until
  // unloadVision().
  async function ensureServer(profile, images = null, { signal = null } = {}) {
    const shutdown = shutdownSignal();
    shutdown.throwIfAborted();
    if (images?.length) context.noteImageTurn();
    const model = context.findLlamaModel(profile);
    return ensureServerConfig(model, chatMmprojToLoad(model), profile, null, signal);
  }

function chatMmprojToLoad(model) {
    return context.state.visionWanted ? context.chatMmprojFor(model) : null;
  }

// #666: a chat turn waits out a llama-server (re)start or a brief outage
  // instead of failing. Retries back off (2s, 6s, 18s, or the cooldown if
  // longer) while they fit in LLAMA_SERVER_TURN_WAIT_MS (20s), then the
  // profile's fallbackProfile gets one try. onWait fires at most once, the
  // first time the turn actually has to wait. Resolves to the profile that
  // is ready; rejects with the primary's error when nothing came up.
  async function waitForServer(profile, onWait = null, images = null, { signal = null } = {}) {
    const shutdown = shutdownSignal();
    shutdown.throwIfAborted();
    if (images?.length) context.noteImageTurn();
    let waited = false;
    const notify = () => {
      if (waited) return;
      waited = true;
      if (onWait) onWait();
    };
    const deadline = context.nowMs() + Number(context.env.LLAMA_SERVER_TURN_WAIT_MS || 20000);
    const model = context.findLlamaModel(profile);
    for (let delayMs = 2000; ; delayMs *= 3) {
      try {
        await ensureServerConfig(model, chatMmprojToLoad(model), profile, notify, signal);
        shutdown.throwIfAborted();
        signal?.throwIfAborted();
        return profile;
      } catch (e) {
        shutdown.throwIfAborted();
        signal?.throwIfAborted();
        const waitMs = Math.max(delayMs, e.retryAfterMs || 0);
        if (e?.code !== 'RESOURCE_WAIT_TIMEOUT' && context.nowMs() + waitMs <= deadline) {
          notify();
          await untilShutdown(() => context.sleep(waitMs, null, {
            signal: signal ? AbortSignal.any([signal, shutdown]) : shutdown,
          }));
          continue;
        }
        if (context.env.MANA_AETHER_KV) throw e;
        const fallback = context.backupProfileFor(profile);
        if (!fallback) throw e;
        try {
          const fallbackModel = context.findLlamaModel(fallback);
          await ensureServerConfig(fallbackModel, chatMmprojToLoad(fallbackModel), fallback, notify, signal);
        } catch {
          shutdown.throwIfAborted();
          throw e;
        }
        return fallback;
      }
    }
  }

  return { serverPort, isHealthy, getRunningModelPath, sameModelPath, startServer, startCooldownMs, ensureServerConfig, settleBuild, ensureServer, chatMmprojToLoad, waitForServer };
}

module.exports = { createServerStartup };
