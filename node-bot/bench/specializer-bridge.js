"use strict";

// Compatibility service for the existing numeric v2 verifier. It forwards only
// the four local inference routes. No caller-supplied verdicts or signing data.
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { once } = require("node:events");
const assert = require("node:assert/strict");
const { digest, withBackend } = require("./specializer-launch");

function snapshot(out, pin) {
  const { protectedPath } = require("./specializer-launch");
  const read = name => {
    const file = path.join(out, name);
    protectedPath(file);
    assert(fs.statSync(file).size <= 8 * 1024 * 1024);
    return fs.readFileSync(file, "utf8");
  };
  return { pin, manifest: read("bridge.json"), text: read("closed"), log: read("receipts.jsonl") };
}
function verifyClosed(out, pin) {
  return authenticate(snapshot(out, pin)).length;
}
function authenticate({ pin, manifest, text, log }) {
  assert.equal(digest(manifest), pin);
  const { identity } = JSON.parse(manifest);

  const { payload, signature } = JSON.parse(text);
  assert.equal(text, JSON.stringify({ payload, signature }) + "\n");
  assert(crypto.verify(null, Buffer.from(payload), identity.publicKey, Buffer.from(signature, "base64")));

  const lines = log.toString().split("\n");
  assert(lines.pop() === "" && lines.length > 0);
  assert.equal(payload, JSON.stringify({ domain: "mana-bridge-close-v2", pin, log: digest(log), count: lines.length,
    reaped: true, listenerClosed: true }));
  const seen = new Set();
  for (const line of lines) {
    const { trial, nonce, body, raw, signature } = JSON.parse(line);
    assert(!seen.has(nonce));
    seen.add(nonce);
    const bytes = JSON.stringify([body ? "mana-numeric-v2" : "mana-health-v2", identity.weightsSha256, identity.backendSha256,
      trial, nonce, ...(body ? [body] : []), raw]);
    assert(crypto.verify(null, Buffer.from(bytes), identity.publicKey, Buffer.from(signature, "base64")));
  }
  return lines.map(JSON.parse);
}
function verifyTrial(run) {
  const rows = authenticate(run.closure);
  const manifest = JSON.parse(run.closure.manifest);
  assert.deepEqual(manifest.identity, run.identity);
  assert.equal(manifest.mode, run.model.name === "cpu-fixture" ? "fixture" : "review");
  assert.equal(manifest.launch.mode, manifest.mode);
  assert.equal(manifest.port, run.model.port);
  assert.equal(manifest.launch.weightsSha256, run.identity.weightsSha256);
  assert.equal(manifest.launch.backendSha256, run.identity.backendSha256);
  const expected = [...run.dev, ...run.held];
  assert(rows.length > 0 && rows.length === expected.length * 3, "INCOMPLETE_BRIDGE");
  for (const [i, item] of expected.entries()) {
    const [before, answer, after] = rows.slice(i * 3, i * 3 + 3);
    assert.deepEqual(answer, item.capture);
    assert.equal(answer.trial, run.trial + "." + item.group + "." + item.id);
    for (const health of [before, after]) {
      assert(health.trial === answer.trial && !Object.hasOwn(health, "body"));
      const data = JSON.parse(health.raw);
      assert(data.model_loaded === true && data.model === "model.gguf" && data.status === "ok");
    }
  }
}

async function serve(mode, out, config) {
  if (mode === "review") {
    const files = require("./specializer-supervisor").reviewedFiles();
    const suite = require("./specializer-trials").plan("review");
    assert(files.bundle && process.connected && digest(JSON.stringify({ files, suite })) === config.reviewSha256);
  }
  fs.mkdirSync(out, { mode: 0o700 });
  const close = await withBackend(mode, out, config, async ({ launch, exchange, probe }) => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
    const { backendSha256, weightsSha256 } = launch;
    const identity = { publicKey: publicKey.export({ type: "spki", format: "pem" }), backendSha256, weightsSha256 };
    const used = new Set();
    const trials = new Set();
    let busy = true;
    const server = http.createServer(async (req, res) => {
      if (busy) return res.writeHead(409).end();
      busy = true;
      try {
        const post = req.method === "POST" && req.url === "/v1/chat/completions";
        assert(post || (req.method === "GET" && ["/health", "/props", "/v1/models"].includes(req.url)));
        const signed = post || req.url === "/health";
        const trial = req.headers["x-mana-trial"];
        const nonce = req.headers["x-mana-nonce"];
        if (signed) {
          assert(/^[a-f0-9]{48}\.[a-z]+\.[a-z0-9-]+$/.test(trial));
          assert(/^[a-f0-9]{48}$/.test(nonce) && !used.has(nonce) && used.size < 256);
          used.add(nonce);
        }
        let body;
        if (post) {
          assert(!trials.has(trial));
          trials.add(trial);
          let size = 0;
          const chunks = [];
          for await (const chunk of req) {
            size += chunk.length;
            assert(size <= 32768);
            chunks.push(chunk);
          }
          body = new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
          const request = JSON.parse(body);
          const prompt = request.messages[0].content;
          assert(typeof prompt === "string" && prompt.length > 0 && body === require("./specializer-policy").wireBody({ name: "model.gguf" }, prompt));
        }
        const reads = await probe();
        const raw = post ? await exchange(req.url, body) : reads[["/health", "/props", "/v1/models"].indexOf(req.url)];
        if (post) {
          assert.equal(JSON.parse(raw).model, "model.gguf");
          await probe();
        }
        if (signed) {
          const bytes = JSON.stringify([post ? "mana-numeric-v2" : "mana-health-v2", weightsSha256, backendSha256,
            trial, nonce, ...(post ? [body] : []), raw]);
          const signature = crypto.sign(null, Buffer.from(bytes), privateKey).toString("base64");
          fs.appendFileSync(path.join(out, "receipts.jsonl"), JSON.stringify({ trial, nonce, body, raw, signature }) + "\n");
          res.setHeader("X-Mana-Signature", signature);
        }
        res.setHeader("Content-Type", "application/json");
        res.end(raw);
      } catch { res.writeHead(400).end(); }
      finally { busy = false; }
    });
    server.listen(mode === "fixture" ? 0 : 57670, "127.0.0.1");
    await once(server, "listening");
    try {
      const record = { mode, port: server.address().port, launch, identity };
      fs.writeFileSync(path.join(out, "bridge.json"), JSON.stringify(record), { mode: 0o600, flag: "wx" });
      const pin = digest(JSON.stringify(record));
      await require("./specializer-watchdog").anchor({ pin, run: mode === "fixture" ? crypto.randomBytes(24).toString("hex") : config.runId, mode, out });
      busy = false;
      // The external supervisor owns this process and holds its stdin open.
      await new Promise(resolve => {
        process.stdin.once("end", resolve);
        process.stdin.once("data", resolve);
        process.stdin.resume();
      });
      process.stdin.pause();
      assert(!busy, "INCOMPLETE_REQUEST");
      return () => {
        const file = path.join(out, "receipts.jsonl");
        const log = fs.existsSync(file) ? fs.readFileSync(file) : Buffer.alloc(0);
        const payload = JSON.stringify({ domain: "mana-bridge-close-v2", pin, log: digest(log), count: log.toString().split("\n").length - 1,
          reaped: true, listenerClosed: true });
        return JSON.stringify({ payload, signature: crypto.sign(null, Buffer.from(payload), privateKey).toString("base64") }) + "\n";
      };
    } finally {
      const closed = new Promise(resolve => server.close(resolve));
      server.closeAllConnections();
      await closed;
    }
  });
  fs.writeFileSync(path.join(out, "closed"), close(), { flag: "wx" });
}
if (require.main === module) {
  const [mode, out, file] = process.argv.slice(2);
  Promise.resolve().then(() => mode === "verify" ? console.log(verifyClosed(out, file)) : !process.connected
    ? require("./specializer-watchdog").watch(mode, out, file, true)
    : serve(mode, out, file ? JSON.parse(fs.readFileSync(file)) : {}))
    .catch(() => { console.error("BRIDGE_FAILED"); process.exitCode = 1; });
}
module.exports = { verifyClosed, snapshot, verifyTrial };
