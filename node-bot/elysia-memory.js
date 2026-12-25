"use strict";

const { execFile } = require("node:child_process");
const { createHash, createHmac } = require("node:crypto");
const path = require("node:path");

const MAX = (1n << 64n) - 1n;

function word(value) {
  if ((typeof value !== "string" && typeof value !== "bigint") ||
      !/^[0-9]{1,20}$/.test(String(value)) || BigInt(value) > MAX) {
    throw new RangeError("Expected unsigned 64-bit decimal string or bigint");
  }
  return BigInt(value).toString();
}

function entityKey(entity) {
  return createHash("sha256").update("mana:graph:v1:" + String(entity).toLowerCase())
    .digest().readBigUInt64BE();
}

// Each CLI invocation owns one Peer and releases its directory lock on exit.
// Queue through process termination, including after timeouts and failed sessions.
function openElysia({ binary, directory, device, key, store = "graph", ffi = process.env.MANA_ELYSIA_FFI }) {
  if (store !== "graph" && store !== "summaries" && store !== "primary-v1") throw new Error("Unknown Elysia store");
  if (typeof binary !== "string" || typeof directory !== "string" ||
      directory.includes("\0") || !path.isAbsolute(binary) || !path.isAbsolute(directory)) {
    throw new Error("Absolute Elysia paths required");
  }
  const id = word(device);
  const native = require("./elysia-ffi").loadNative(binary, directory, id, ffi !== "0");
  let tail = Promise.resolve();
  let pending = 0;
  let closed = false;
  let listener;

  function run(op, args, onListening) {
    if (closed) return Promise.reject(new Error("Elysia closed"));
    if (pending >= 128) return Promise.reject(new Error("Elysia queue full"));
    const network = op === "serve" || op === "sync";
    if (network && (typeof key !== "string" || !/^[a-f0-9]{64}$/i.test(key))) {
      return Promise.reject(new Error("Elysia requires a 64-digit hex key"));
    }
    pending++;
    const result = tail.then(() => native && !network ? native(op, args) : new Promise((resolve, reject) => {
      if (op === "serve" && closed) return reject(new Error("Elysia closed"));
      const env = { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH };
      if (network) {
        env.ELYSIA_KEY = createHmac("sha256", Buffer.from(key, "hex"))
          .update("mana:elysia:v1:" + store).digest("hex");
      }
      const child = execFile(binary, [directory, id, op, ...args], {
        env, windowsHide: true, timeout: 30000, killSignal: "SIGKILL",
        maxBuffer: 10 * 1024 * 1024,
      }, (error, stdout, stderr) => {
        listener = undefined;
        if (!error) return resolve(stdout.trim());
        if (op === "get" && error.code === 1 && stderr.trim() === "elysia: key missing") {
          return resolve(null);
        }
        reject(new Error("Elysia " + op + " failed (" + (error.signal || error.code) + ")"));
      });
      if (op === "serve") {
        listener = child;
        let output = "";
        child.stdout.on("data", (chunk) => {
          output += chunk;
          const ready = /^listening (127\.0\.0\.1:\d+)\r?\n/.exec(output);
          if (ready && onListening) {
            const notify = onListening;
            onListening = null;
            try { notify(ready[1]); } catch (error) {
              child.kill("SIGKILL");
              // execFile rejects on termination, keeping the queue locked until then.
            }
          }
        });
      }
    })).finally(() => { pending--; });
    tail = result.catch(() => {});
    return result;
  }

  // ACP callers require synchronous acknowledgement. Only the dedicated
  // primary owner uses these methods, excluding writes during peer exchanges.
  function blocking(op, args) {
    if (pending || closed) throw new Error("Elysia busy or closed");
    if (native) return native(op, args);
    return require("node:child_process").execFileSync(binary, [directory, id, op, ...args], {
      env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH },
      windowsHide: true, timeout: 30000, maxBuffer: 10 * 1024 * 1024,
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  }

  return {
    backend: native ? "ffi" : "cli",
    scanSync() {
      const rows = blocking("scan", ["0", String(MAX)]);
      if (native) return rows;
      return rows ? rows.split(/\r?\n/).map(line =>
        line.split(" ").map(part => BigInt(word(part)))) : [];
    },
    putSync(k, v) { blocking("put", [word(k), word(v)]); },
    async get(k) {
      const value = await run("get", [word(k)]);
      return value === null ? null : BigInt(word(value));
    },
    async put(k, v) { await run("put", [word(k), word(v)]); },
    async delete(k) { await run("del", [word(k)]); },
    async scan(prefix = "") {
      if (typeof prefix !== "string" || !/^[a-f0-9]{0,16}$/i.test(prefix)) {
        throw new Error("Expected a hexadecimal key prefix");
      }
      const bounds = ["0", "f"].map(fill => BigInt("0x" + prefix.padEnd(16, fill)).toString());
      const rows = await run("scan", bounds);
      if (native) return rows;
      return rows ? rows.split(/\r?\n/).map(line =>
        line.split(" ").map(part => BigInt(word(part)))) : [];
    },
    async serveOnce(port = 0, onListening) {
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid port");
      return run("serve", ["127.0.0.1:" + port, "--once"], onListening);
    },
    async sync(address) {
      if (typeof address !== "string" || !/^127\.0\.0\.1:\d{1,5}$/.test(address)) {
        throw new Error("Expected loopback peer");
      }
      return run("sync", [address]);
    },
    close() {
      closed = true;
      listener?.kill("SIGKILL");
      return tail;
    },
  };
}

function configuredElysia(env = process.env, store = "graph") {
  if (env.MANA_ELYSIA_ENABLED !== "1") return null;
  try {
    return openElysia({
      binary: env.MANA_ELYSIA_BINARY, directory: env.MANA_ELYSIA_DIR,
      ffi: env.MANA_ELYSIA_FFI, device: env.MANA_ELYSIA_DEVICE, key: env.MANA_ELYSIA_KEY, store,
    });
  } catch {
    console.warn("Invalid Elysia configuration. Peer unavailable.");
    return null;
  }
}

module.exports = { openElysia, configuredElysia, entityKey };
