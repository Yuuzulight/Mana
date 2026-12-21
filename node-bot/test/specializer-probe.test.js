"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawn, execFileSync } = require("node:child_process");
const { once } = require("node:events");
const { diagnostic, checkTokens } = require("../bench/specializer-digit");
const { guardPin, probePin } = require("../bench/specializer-probe");
const { backendPin } = require("../bench/specializer-tiny");
const { cpuDecision } = require("../bench/specializer-guard");
const hash = value => crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
const { MANA_PROBE_TEST_EXPORT: bundle, MANA_PROBE_TEST_BACKEND: backend, MANA_PROBE_TEST_OUTPUT: root } = process.env;

test("exact Qwen framing, EOS and CPU-only evidence", () => {
  const args = diagnostic();
  const good = { prompt_tokens: [151644, 882, 198, 22, 151645, 198, 151644, 77091, 198], generated_tokens: [22, 151645],
    generated_text: "7", device: "Aether CPU Reference Backend", vram_allocated_bytes: 0, moe_h2d_transfers: 0,
    mapped_model_bytes: 491400032 };
  const run = reply => checkTokens({ args, stdout: Buffer.from(JSON.stringify(reply)).toString("base64"),
    code: 0, stderr: "", ms: 1 }, true);
  run(good);
  for (const change of [{ prompt_tokens: good.prompt_tokens.slice(1) }, { generated_tokens: [22] },
    { generated_tokens: [151643, 151645] }, { generated_tokens: [151645, 151645] },
    { generated_tokens: [...Array(63).fill(22), 151645] }, { generated_tokens: [-1, 151645] },
    { device: "GPU" }, { vram_allocated_bytes: 1 }, { moe_h2d_transfers: 1 }]) assert.throws(() => run({ ...good, ...change }));
});

test("sealed probe cannot score or reserve, signs both outcomes and stops on lease loss",
  { skip: !(bundle && backend && root), timeout: 90000 }, async () => {
    const entry = path.join(bundle, "node-bot/bench/specializer-probe.js");
    const run = (...args) => execFileSync(process.execPath, ["--no-global-search-paths", entry, ...args],
      { windowsHide: true, encoding: "utf8", timeout: 10000, stdio: "pipe" });
    const desc = JSON.parse(run("describe"));
    assert.equal(desc.probePin, probePin);
    const inventory = Object.keys(JSON.parse(fs.readFileSync(path.join(bundle, "review-files.json"))));
    assert(!inventory.some(f => /attestation|capture|trials|hidden|judge|specializer-coding|specialize\.js/.test(f)));
    const ledger = path.join(root, ".mana/specializer/used-holdouts");
    fs.mkdirSync(ledger, { recursive: true });
    fs.writeFileSync(path.join(ledger, "existing"), "reserved", { flag: "wx" });
    function snapshot() {
      return fs.readdirSync(ledger).map(name => [name, fs.readFileSync(path.join(ledger, name), "hex"),
        fs.statSync(path.join(ledger, name)).mtimeMs, fs.statSync(ledger).mtimeMs]);
    }
    const before = snapshot();
    assert.throws(() => run("coding", root));
    for (const kind of ["valid", "bad", "stale", "loss"]) {
      const dir = path.join(root, kind);
      fs.mkdirSync(dir);
      const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
      const config = { mode: "probe-fixture", runId: crypto.randomBytes(24).toString("hex"), backend, backendSha256: backendPin,
        guardFile: path.join(dir, "lease.json"), guardKey: publicKey.export({ type: "spki", format: "pem" }),
        bundlePin: desc.bundlePin, probePin, bad: kind === "bad" };
      config.guardPin = guardPin(config);
      const grant = { ...config, scope: config.mode, expiresMs: Date.now() + 60000, cpuCeiling: 85, release: true,
        isolation: "AppContainer-stdio", stop: false };
      const file = path.join(dir, "config.json"), out = path.join(dir, "run");
      fs.writeFileSync(file, JSON.stringify(config));
      let started = false, sent = 0;
      function refresh() {
        if (started && kind === "loss") return;
        const now = Date.now(), issuedMs = now - (kind === "stale" ? 2000 : 0);
        const payload = JSON.stringify(cpuDecision({ issuedMs, cpuPercent: 10, ramPercent: 50, gameplay: false }, grant, now));
        const signature = crypto.sign(null, Buffer.from(payload), privateKey).toString("base64");
        fs.writeFileSync(config.guardFile + ".new", JSON.stringify({ payload, signature }));
        // A Windows reader can briefly hold a non-delete-sharing handle.
        // Retry publication of the same signed timestamp, never extend it.
        for (let retry = 0; ; retry++) {
          try { fs.renameSync(config.guardFile + ".new", config.guardFile); break; }
          catch (error) {
            if (retry === 5 || !["EPERM", "EBUSY", "EACCES"].includes(error.code)) throw error;
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
          }
        }
        sent++;
      }
      refresh();
      const timer = setInterval(refresh, 150);
      const child = spawn(process.execPath, ["--no-global-search-paths", entry, "capture", out, file], { windowsHide: true,
        env: { ...process.env, USERPROFILE: root, MANA_PROBE_CONFIG_SHA256: hash(config) }, stdio: ["ignore", "pipe", "inherit"] });
      const stdout = [];
      child.stdout.on("data", data => {
        stdout.push(data);
        if (Buffer.concat(stdout).toString().includes("PROBE_STARTED")) started = true;
      });
      let code;
      try { [code] = await once(child, "exit"); } finally { clearInterval(timer); }
      const pin = fs.readFileSync(out + ".pin", "utf8");
      const record = JSON.parse(run("verify", out, pin));
      assert.equal(record.passed, kind === "valid", JSON.stringify(record));
      assert.equal(code, record.passed ? 0 : 1);
      assert.equal(started, kind !== "stale");
      if (started) assert(record.cleaned && record.samples > 3 && sent > 3);
      if (kind === "loss") assert.equal(record.failure, "GUARD_LOST");
      if (kind === "bad") assert.equal(record.failure, "DIAGNOSTIC_FAILED");
      assert.throws(() => run("verify", out, "f".repeat(64)));
      const marker = path.join(out, "closed");
      const original = fs.readFileSync(marker);
      fs.writeFileSync(marker, original.toString().replace('"signature":"', '"signature":"X'));
      assert.throws(() => run("verify", out, pin));
      fs.writeFileSync(marker, original);
      assert.deepEqual(snapshot(), before);
      console.log(kind, pin, record.failure, record.samples, "ledger unchanged");
    }
    fs.writeFileSync(path.join(root, "ledger-before-after.json"), JSON.stringify({ before, after: snapshot() }));
  });
