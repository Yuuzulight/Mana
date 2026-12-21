"use strict";
// Explicit test double. Its scripted outputs model one regression and one recovery.
const fs = require("node:fs");
const http = require("node:http");
const [weights, port] = process.argv.slice(2);
const config = JSON.parse(fs.readFileSync(weights, "utf8"));
const model = "model.gguf";
http.createServer((req, res) => {
  let raw = "";
  req.on("data", chunk => { raw += chunk; });
  req.on("end", () => {
    const send = data => res.end(JSON.stringify(data));
    if (req.url === "/health") return send({ status: "ok", model_loaded: true, model, device: "CPU fixture" });
    if (req.url === "/props") return send({ model_alias: model, model_path: weights, default_generation_settings: { n_ctx: 4096 }, total_slots: 1 });
    if (req.url === "/v1/models") return send({ data: [{ id: model, loaded: true, owned_by: "fixture" }] });
    if (req.url !== "/v1/chat/completions") return res.writeHead(404).end();
    const prompt = JSON.parse(raw).messages[0].content;
    const index = Number(prompt.includes("Check both boundaries"));
    const content = prompt.includes("integer literal") ? "14" : config[index];
    send({ model, choices: [{ finish_reason: "stop", message: { role: "assistant", content } }] });
  });
}).listen(Number(port), "127.0.0.1");
