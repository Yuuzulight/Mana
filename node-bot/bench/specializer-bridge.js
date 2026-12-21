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

function verifyClosed(out, pin) {
  const manifest = fs.readFileSync(path.join(out, "bridge.json"));
  assert.equal(digest(manifest), pin);
  const { identity } = JSON.parse(manifest);
  const text = fs.readFileSync(path.join(out, "closed"), "utf8");
  const { payload, signature } = JSON.parse(text);
  assert.equal(text, JSON.stringify({ payload, signature }) + "\n");
  assert(crypto.verify(null, Buffer.from(payload), identity.publicKey, Buffer.from(signature, "base64")));
  const log = fs.readFileSync(path.join(out, "receipts.jsonl"));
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
  return lines.length;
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
      if (mode === "review") await require("./specializer-watchdog").anchor({ pin, run: config.runId, mode, out });
      else console.log("BRIDGE_PIN", pin);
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
  Promise.resolve().then(() => mode === "verify" ? console.log(verifyClosed(out, file)) : mode === "review" && !process.connected
    ? require("./specializer-watchdog").watch(mode, out, file, true)
    : serve(mode, out, file ? JSON.parse(fs.readFileSync(file)) : {}))
    .catch(() => { console.error("BRIDGE_FAILED"); process.exitCode = 1; });
}
module.exports = { verifyClosed };
