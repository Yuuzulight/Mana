"use strict";

// Run in a dedicated process with the pinned CLI and library side by side.
const assert = require("node:assert/strict");
const { ChildProcess } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { openElysia } = require("./elysia-memory");

async function benchmark() {
  const binary = process.env.MANA_TEST_ELYSIA;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mana-elysia-bench-"));
  const original = ChildProcess.prototype.spawn;
  let launches = 0;
  ChildProcess.prototype.spawn = function (...args) {
    launches++;
    return original.apply(this, args);
  };
  const times = {};
  try {
    for (const backend of ["cli", "ffi"]) {
      const peer = openElysia({ binary, device: "1", directory: path.join(root, backend),
        ffi: backend === "ffi" ? "1" : "0" });
      try {
        assert.equal(peer.backend, backend);
        async function cycle(i) {
          const k = 0xab00000000000000n + BigInt(i);
          await peer.put(k, k);
          assert.equal(await peer.get(k), k);
          assert.deepEqual(await peer.scan("ab"), [[k, k]]);
          await peer.delete(k);
          assert.equal(await peer.get(k), null);
        }
        await cycle(0);
        launches = 0;
        const start = performance.now();
        for (let i = 1; i <= 12; i++) await cycle(i);
        times[backend] = performance.now() - start;
        assert.equal(launches, backend === "cli" ? 60 : 0);
        console.log({ backend, calls: 60, launches, ms: times[backend] });
      } finally {
        await peer.close();
      }
    }
    console.log({ speedup: times.cli / times.ffi });
  } finally {
    ChildProcess.prototype.spawn = original;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

benchmark().catch(error => { console.error(error); process.exitCode = 1; });
