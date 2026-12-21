"use strict";
// Only for cooperating, host-spawned apps on private pipes. No foreground
// lookup or system input. The child verifies its own HWNDs on every command.
const { createInterface } = require("node:readline");

async function bindOwnedWindow(proc) {
  proc.stdin.on("error", () => { closed = true; });
  const lines = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
  let busy = false, closed = false;
  function close() {
    if (!closed) proc.stdin.end("quit\n");
    closed = true;
  }
  async function receive() {
    let timer;
    try {
      return await Promise.race([lines.next().then(line => line.value), new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error("Window unavailable")), 5000);
      })]);
    } catch (error) {
      close();
      throw error;
    } finally { clearTimeout(timer); }
  }
  const id = await receive();
  if (!/^owned-\d+-\d+-\d+$/.test(id) || Number(id.split("-")[1]) !== proc.pid) {
    close();
    throw Error("Unbound window");
  }
  async function command(text) {
    if (closed || busy || proc.exitCode !== null) throw Error("Window unavailable");
    busy = true;
    try {
      proc.stdin.write(text + "\n");
      const state = JSON.parse(await receive());
      if (state.id !== id || !Number.isSafeInteger(state.count) || typeof state.app !== "string" ||
          !/^[a-zA-Z][a-zA-Z0-9_-]{0,47}$/.test(state.name)) throw Error("Window changed");
      return state;
    } finally { busy = false; }
  }
  let latest;
  const read = async () => (latest = await command("state " + id));
  return { id, count: async () => (await read()).count, close, driver: {
    isAvailable: () => !closed && proc.exitCode === null,
    verifyWindow: async target => target === id && (await read()).id === target,
    readScreenForWindow: async target => {
      if (target !== id) throw Error("Wrong window");
      const state = await read();
      return { windowId: id, status: "ok", source: "accessibility_tree", app: state.app,
        elements: [{ ref: "u1", name: state.name, role: "button", enabled: state.enabled === true }] };
    },
    pressButtonForWindow: async (target, button, { signal }) => {
      if (target !== id) throw Error("Wrong window");
      const state = latest;
      signal.throwIfAborted();
      if (!state || state.name !== button || state.enabled !== true) throw Error("Button changed");
      const result = await command("press " + id + " " + button);
      return { target, button, status: result.count === state.count + 1 ? "ok" : "error" };
    },
  } };
}
module.exports = { bindOwnedWindow };
