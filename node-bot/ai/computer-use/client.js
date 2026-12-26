const { spawn } = require("node:child_process");
const { createInterface } = require("node:readline");
const path = require("node:path");

const executable = path.join(__dirname, "helper/bin/Release/net10.0-windows/ManaUia.exe");

function validPath(file) {
  return typeof file === "string" && /^[a-z]:\\[^:*?"<>|\r\n]+\.exe$/i.test(file) &&
    path.win32.normalize(file) === file && !/discord/i.test(file);
}

// One in-flight operation. Never retry an action after a timeout or transport loss.
function createClient({ allow, fixture = false, compareFocus = false } = {}) {
  if (!fixture && !validPath(allow)) throw new Error("Explicit executable path required");
  const child = spawn(executable, fixture ? [compareFocus ? "--fixture-auto-focus" : "--fixture"] : ["--allow", allow], {
    windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
  });
  let pending, closed = false, id = 0;
  const exited = new Promise(resolve => child.once("close", resolve));
  function close(reason = new Error("UIA helper closed")) {
    if (closed) return exited;
    closed = true;
    process.off("exit", onExit);
    pending?.finish(reason);
    child.kill();
    return exited;
  }
  const onExit = () => close();
  process.once("exit", onExit);
  child.on("error", close);
  child.stdin.on("error", close);
  child.on("close", onExit);
  createInterface({ input: child.stdout }).on("line", line => {
    try {
      const reply = JSON.parse(line);
      if (!pending || reply.jsonrpc !== "2.0" || reply.id !== id) return close();
      pending.finish(reply.error && new Error(reply.error.message), reply.result);
    } catch { close(); }
  });

  async function call(method, params = {}, signal) {
    signal?.throwIfAborted();
    if (closed || pending) throw new Error("UIA helper closed or busy");
    const line = JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n";
    return new Promise((resolve, reject) => {
      const abort = () => close(signal.reason);
      const timer = setTimeout(() => close(new Error("UIA timeout")), 8000);
      pending = { finish(error, result) {
        pending = null;
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        if (error) reject(error);
        else resolve(result);
      }};
      signal?.addEventListener("abort", abort, { once: true });
      child.stdin.write(line);
    });
  }
  return { call, close, exited };
}

module.exports = { createClient, executable, validPath };
