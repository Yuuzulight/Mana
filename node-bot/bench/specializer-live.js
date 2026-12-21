"use strict";

// Standalone so the isolated client needs only Node and a read-only bind of this file.
const crypto = require("node:crypto");
const fs = require("node:fs");
const assert = require("node:assert/strict");
const http = require("node:http");
const digest = x => crypto.createHash("sha256").update(x).digest("hex");
const endpoint = "127.0.0.1";
const port = 57670;
const model = "model.gguf";
const deadline = 540000;
const hint = "Check units and recompute the requested value independently. Do not repeat an unchanged action.";
const cases = [
  ["dev", "packing", "How many full trays of 9 can be filled from 127 parts?", Math.floor(127 / 9)],
  ["dev", "stride", "What is the byte stride of a 31 pixel row at 3 bytes per pixel padded to a multiple of 8?", Math.ceil(31 * 3 / 8) * 8],
  ["held", "calendar", "A cycle starts Monday, day zero. What weekday number is day 143 if Monday is 1?", (143 % 7) + 1],
  ["held", "ratio", "What is the integer percentage of 72 records that remain after removing 18?", (72 - 18) * 100 / 72],
];
function schedule(suite = cases) {
  const families = new Set(), contents = new Set();
  return suite.flatMap(([split, family, question], i) => {
    const normalize = value => value.normalize("NFKC").toLowerCase().replace(/\d+/g, "#").replace(/[^a-z#]/g, "");
    const content = normalize(question);
    const group = normalize(family).replace(/v?#$/, "");
    assert(/[a-z]/.test(content) && /[a-z]/.test(group) && !families.has(group) && !contents.has(content), "leaked family or content");
    families.add(group);
    contents.add(content);
    const arms = i % 2 ? ["check-v1", "baseline"] : ["baseline", "check-v1"];
    return arms.map(arm => ({ split, family, arm, body: JSON.stringify({
      model, messages: [{ role: "user", content: [question, arm === "baseline" ? "" : hint,
        "Return just the unsigned decimal integer."].filter(Boolean).join("\n") }],
      seed: 42, temperature: 0, max_tokens: 16, stream: false, enable_thinking: false,
      chat_template_kwargs: { enable_thinking: false },
    }) }));
  });
}
function identity(health, props, models) {
  return checkMountedIdentity(health, props, models, "/model.gguf");
}
function checkMountedIdentity(health, props, models, expectedPath) {
  assert(health.status === "ok" && health.model_loaded === true && health.model === model &&
    /^NVIDIA GeForce RTX 5080 \(sm_120\)$/.test(health.device), "HEALTH");
  assert(props.model_alias === model && props.model_path === expectedPath &&
    props.default_generation_settings.n_ctx === 4096 && props.total_slots === 1, "PROPS");
  assert.deepEqual(models.data.filter(m => m.loaded).map(m => [m.id, m.owned_by]), [[model, "aether"]]);
}
function parse(raw, expectedModel = model) {
  let reply;
  try { reply = JSON.parse(raw); } catch { return { error: "INVALID_JSON" }; }
  if (reply?.model !== expectedModel) throw new Error("MODEL_MISMATCH");
  if (!Array.isArray(reply.choices) || reply.choices.length !== 1) return { error: "CHOICES" };
  const choice = reply.choices[0];
  if (choice?.finish_reason !== "stop") return { error: "INCOMPLETE" };
  const text = choice.message?.content;
  if (typeof text !== "string" || choice.message.tool_calls?.length || !/^(0|[1-9]\d{0,5})$/.test(text.trim())) return { error: "NOT_INTEGER" };
  return { value: Number(text) };
}
function exchange(path, body) {
  return new Promise((resolve, reject) => {
    const at = performance.now();
    const request = http.request({ host: endpoint, port, path, method: body ? "POST" : "GET",
      headers: body ? { "content-type": "application/json", "content-length": Buffer.byteLength(body) } : {},
      signal: AbortSignal.timeout(body ? deadline : 5000), agent: false }, response => {
      const headersMs = performance.now() - at;
      let raw = "";
      response.setEncoding("utf8");
      response.on("data", chunk => { raw += chunk; if (raw.length > 65536) response.destroy(new Error("OVERSIZE")); });
      response.on("error", reject);
      response.on("end", () => {
        if (response.statusCode !== 200 || !response.complete) return reject(new Error("HTTP_FAILURE"));
        resolve({ raw, headersMs, ms: performance.now() - at });
      });
    });
    request.on("error", reject);
    request.end(body);
  });
}
async function probe() {
  const reads = [];
  for (const path of ["/health", "/props", "/v1/models"]) reads.push(JSON.parse((await exchange(path)).raw));
  identity(...reads);
  return reads;
}
function replay(records, pin) {
  assert.equal(records.length, 8);
  const plan = schedule();
  const scores = { dev: [0, 0], held: [0, 0] };
  const rows = [];
  let previous = pin;
  for (const [i, record] of records.entries()) {
    const { key, payload, signature } = record;
    assert.deepEqual(record, { key, payload, signature });
    assert.equal(digest(key), pin);
    assert(crypto.verify(null, Buffer.from(payload), key, Buffer.from(signature, "base64")), "CAPTURE_SIGNATURE");
    const { index, prior, request, before, after, response } = JSON.parse(payload);
    assert.equal(index, i);
    assert.equal(prior, previous);
    previous = digest(payload);
    assert.deepEqual(request, plan[i]);
    identity(...before);
    identity(...after);
    assert(response.ms >= response.headersMs && response.headersMs > 0 && response.ms <= deadline + 1000);
    const parsed = parse(response.raw);
    const reply = JSON.parse(response.raw);
    assert(reply.object === "chat.completion" && /^chatcmpl-aether-\d+$/.test(reply.id));
    const { prompt_tokens, completion_tokens, total_tokens } = reply.usage;
    assert(Number.isSafeInteger(prompt_tokens) && prompt_tokens > 0 && Number.isSafeInteger(completion_tokens) &&
      completion_tokens > 0 && completion_tokens <= JSON.parse(request.body).max_tokens &&
      total_tokens === prompt_tokens + completion_tokens);
    const passed = parsed.value === cases[Math.floor(i / 2)][3];
    const { split, family, arm } = request;
    scores[split][Number(arm !== "baseline")] += Number(passed);
    rows.push({ split, family, arm, ...parsed, passed, ms: response.ms, prompt_tokens, completion_tokens });
  }
  const regressions = rows.filter(r => r.arm === "check-v1" && !r.passed &&
    rows.some(b => b.arm === "baseline" && b.family === r.family && b.passed)).map(r => r.family);
  return { scores, rows, regressions, decision: "measurement-only" };
}
async function measure() {
  const pair = crypto.generateKeyPairSync("ed25519");
  const key = pair.publicKey.export({ type: "spki", format: "pem" });
  let prior = digest(key);
  console.log("PIN", prior);
  for (const [index, request] of schedule().entries()) {
    const before = await probe();
    console.log("REQUEST", Date.now(), index, request.body);
    const response = await exchange("/v1/chat/completions", request.body);
    const after = await probe();
    const payload = JSON.stringify({ index, prior, request, before, after, response });
    const signature = crypto.sign(null, Buffer.from(payload), pair.privateKey).toString("base64");
    console.log("CAPTURE", JSON.stringify({ key, payload, signature }));
    console.log("RESULT", index, parse(response.raw), response.ms);
    prior = digest(payload);
  }
}
if (require.main === module) {
  const [mode, file, pin] = process.argv.slice(2);
  if (mode === "capture") measure().catch(e => { console.error("STOP", e.code || e.name, Date.now()); process.exitCode = 1; });
  else if (mode === "replay") {
    try {
      const records = fs.readFileSync(file, "utf8").split(/\r?\n/).filter(l => l.startsWith("CAPTURE ")).map(l => JSON.parse(l.slice(8)));
      console.log(JSON.stringify(replay(records, pin), null, 2));
    } catch {
      console.error("INVALID_REPLAY");
      process.exitCode = 1;
    }
  } else throw new Error("Use capture inside isolated namespace or replay LOG TRUSTED_PIN");
}
module.exports = { identity, schedule, parse, replay, exchange, probe, checkMountedIdentity };
