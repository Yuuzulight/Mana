"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { ChildProcess } = require("node:child_process");
const { openElysia } = require("../elysia-memory");
const binary = process.env.MANA_TEST_ELYSIA;

test("absent sibling library chooses CLI", () => {
  assert.equal(openElysia({ binary: __filename, directory: __dirname, device: "1" }).backend, "cli");
});

test("real CLI and FFI preserve words, prefix bounds, tombstones and device errors",
  { skip: !binary || process.env.MANA_TEST_ELYSIA_FFI !== "1" }, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mana-雪-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const max = (1n << 64n) - 1n;
    const payload = Buffer.concat([Buffer.from("雪🌱"), Buffer.from([0, 255, 128, 0, 1, 2, 3, 4, 5])]);
    const spawn = t.mock.method(ChildProcess.prototype, "spawn");
    for (const ffi of ["0", "1"]) {
      const directory = path.join(root, ffi);
      const options = { binary, directory, device: "1", ffi };
      const peer = openElysia(options);
      assert.equal(peer.backend, ffi === "1" ? "ffi" : "cli");
      spawn.mock.resetCalls();
      peer.putSync(0n, 0n);
      await peer.put(max, payload.readBigUInt64BE());
      await peer.put(max - 1n, payload.readBigUInt64BE(8));
      const copy = Buffer.alloc(16);
      copy.writeBigUInt64BE(await peer.get(max));
      copy.writeBigUInt64BE(await peer.get(max - 1n), 8);
      assert.deepEqual(copy, payload);
      assert.deepEqual(await peer.scan("F"), peer.scanSync().slice(1));
      assert.deepEqual(await peer.scan("ffffffffffffffff"), [[max, payload.readBigUInt64BE()]]);
      await peer.delete(max);
      assert.equal(await peer.get(max), null);
      await peer.close();
      await peer.close();
      await assert.rejects(peer.get(max), /closed/);
      const wrong = openElysia({ ...options, device: "2" });
      await assert.rejects(wrong.get(0n), /get failed/);
      await wrong.close();
      assert.equal(spawn.mock.callCount(), ffi === "1" ? 0 : 9);
      const other = openElysia({ ...options, ffi: ffi === "0" ? "1" : "0" });
      assert.equal(await other.get(max), null);
      assert.deepEqual(await other.scan("0"), [[0n, 0n]]);
      await other.close();
    }
  });
