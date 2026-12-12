import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const packageScript = fileURLToPath(new URL("./build-v2-release.sh", import.meta.url));
const packagerStop = 42;
const sidecar = Buffer.from("Sylphira executable fixture");
const digest = createHash("sha256").update(sidecar).digest("hex");
const unix = { skip: process.platform === "win32" };

function runToPackager(t, pinnedHash) {
  const root = mkdtempSync(join(tmpdir(), "mana-sylphira-package-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  const input = join(root, "private Sylphira file");
  const receipt = join(root, "receipt.json");
  mkdirSync(bin);
  writeFileSync(input, sidecar, { mode: 0o700 });
  writeFileSync(join(bin, "npm"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  writeFileSync(join(bin, "npx"), `#!/usr/bin/env node
const assert = require("node:assert/strict");
const fs = require("node:fs");
const [cli, command, flag, configPath] = process.argv.slice(2);
assert.deepEqual([cli, command, flag], ["tauri", "build", "--config"]);
const resources = JSON.parse(fs.readFileSync(configPath)).bundle.resources;
const [[staged, destination]] = Object.entries(resources);
fs.writeFileSync(process.env.MANA_SYLPHIRA_BINARY, "changed after verification");
fs.writeFileSync(process.env.MANA_PACKAGE_TEST_RECEIPT, JSON.stringify({
  staged, destination, mode: fs.statSync(staged).mode & 0o777,
  bytes: fs.readFileSync(staged).toString(), configPath,
}));
process.exit(${packagerStop});
`, { mode: 0o700 });
  const result = spawnSync("bash", [packageScript], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      OUT_DIR: join(root, "out"),
      MANA_SYLPHIRA_BINARY: input,
      MANA_SYLPHIRA_SHA256: pinnedHash,
      MANA_PACKAGE_TEST_RECEIPT: receipt,
    },
  });
  return { result, receipt, input };
}

test("the Unix bundler receives a verified executable copy with stable bytes", unix, (t) => {
  const { result, receipt, input } = runToPackager(t, digest);
  assert.equal(result.status, packagerStop, result.stderr);
  const packed = JSON.parse(readFileSync(receipt));
  assert.notEqual(packed.staged, input);
  assert.equal(packed.destination, "sylphira/sylphira-embed");
  assert.equal(packed.mode, 0o755);
  assert.equal(packed.bytes, sidecar.toString());
  assert.equal(existsSync(packed.staged), false);
  assert.equal(existsSync(packed.configPath), false);
});

test("the Unix packer rejects a mismatched checksum before invoking Tauri", unix, (t) => {
  const { result, receipt } = runToPackager(t, "0".repeat(64));
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /does not match MANA_SYLPHIRA_SHA256/);
  assert.equal(existsSync(receipt), false);
});
