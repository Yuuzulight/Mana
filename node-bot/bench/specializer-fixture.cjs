"use strict";
// The native helper supplies an AppContainer with no network capabilities.
// The fixture speaks only framed JSON over inherited pipes.
const fs = require("node:fs");
const [original, port, tree] = process.argv.slice(2);
const config = JSON.parse(fs.readFileSync("model.gguf"));
const model = "model.gguf";
const send = data => console.log(JSON.stringify(data));
const socket = require("node:net").connect(Number(port), "127.0.0.1");
socket.once("connect", () => process.exit(71));
socket.once("error", error => {
  if (!["EACCES", "ETIMEDOUT"].includes(error.code)) process.exit(72);
  const descendant = tree === "tree" ? require("node:child_process").spawn(process.execPath,
    ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" }) : null;
  send({ pid: process.pid, denied: error.code, descendant: descendant?.pid });
  require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
    const { route, body } = JSON.parse(line);
    if (route === "/health") return send({ status: "ok", model_loaded: true, model, device: "CPU fixture" });
    if (route === "/props") return send({ model_alias: model, model_path: original, default_generation_settings: { n_ctx: 4096 }, total_slots: 1 });
    if (route === "/v1/models") return send({ data: [{ id: model, loaded: true, owned_by: "fixture" }] });
    if (route !== "/v1/chat/completions") process.exit(73);
    const prompt = JSON.parse(body).messages[0].content;
    let content = prompt.includes("integer literal") ? "14" : config[Number(prompt.includes("Check both boundaries"))];
    if (prompt.startsWith("Set ")) {
      content = prompt.includes("offset") ? "12" : !prompt.includes("Check units") ? "0" :
        prompt.includes("capacity") ? "56" : prompt.includes("timeout") ? "250" : "17";
    }
    send({ model, choices: [{ finish_reason: "stop", message: { role: "assistant", content } }] });
  });
});
