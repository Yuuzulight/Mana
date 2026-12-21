"use strict";

// Normalize repository sources once when exporting. Verification always hashes
// the actual runnable bytes, including the helper, dependencies and holdout code.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const base = path.resolve(__dirname, "../..");
const hash = bytes => crypto.createHash("sha256").update(bytes).digest("hex");
const manifest = "review-files.json";
function tree(dir, prefix = "") {
  const files = [];
  for (const name of fs.readdirSync(dir).sort()) {
    const file = path.join(dir, name);
    const st = fs.lstatSync(file);
    assert(!st.isSymbolicLink(), "UNEXPECTED_LINK");
    if (st.isDirectory()) files.push(...tree(file, prefix + name + "/"));
    else {
      assert(st.isFile());
      files.push(prefix + name);
    }
  }
  return files;
}
function inventory(dir) {
  const rows = tree(dir).filter(f => f !== manifest).sort();
  return Object.fromEntries(rows.map(f => [f, hash(fs.readFileSync(path.join(dir, f)))]));
}
const probeFiles = ["game-wikis.js", "tools/analysis-sandbox.js", "tools/analysis-results.js",
  ...["bundle.js", "launch.js", "scope.js", "tiny.js", "lock.ps1", "cpu.cjs", "probe.js", "digit.js",
    "guard.js", "processes.ps1", "watchdog.js"].map(name => "bench/specializer-" + name)];
function verify(dir = base, expected, probeOnly = false) {
  if (process.platform === "win32") require("./specializer-launch").protectedPath(dir);
  const raw = fs.readFileSync(path.join(dir, manifest), "utf8");
  if (expected) assert.equal(hash(raw), expected, "BUNDLE_PIN");
  const files = inventory(dir);
  assert.equal(raw, JSON.stringify(files) + "\n", "BUNDLE_CHANGED");
  if (probeOnly) {
    const sources = Object.keys(files).filter(f => !f.startsWith("tools/analysis-sandbox/bundle/"));
    assert.deepEqual(sources, probeFiles.map(name => "node-bot/" + name).sort(), "PROBE_ONLY_EXPORT_REQUIRED");
  }
  for (const name of [probeOnly ? "node-bot/bench/specializer-probe.js" : "node-bot/bench/specializer-attestation.js",
    "node-bot/bench/specializer-watchdog.js",
    "tools/analysis-sandbox/bundle/Mana.AnalysisSandbox.exe", "tools/analysis-sandbox/bundle/Mana.AnalysisSandbox.dll"]) {
    assert(files[name], "INCOMPLETE_BUNDLE");
  }
  if (probeOnly) return hash(raw);
  const resolve = require("node:module").createRequire(path.join(dir, "node-bot/package.json")).resolve;
  for (const dep of ["node-gyp-build", "tree-sitter", "tree-sitter-javascript", "diff", "undici"]) {
    const entry = fs.realpathSync(resolve(dep));
    const name = path.relative(dir, entry).split(path.sep).join("/");
    assert(name.startsWith("node-bot/node_modules/" + dep + "/") && files[name], "EXTERNAL_DEPENDENCY");
  }
  return hash(raw);
}
function build(dir, helper, deps, probeOnly = false) {
  const bot = path.join(base, "node-bot");
  const git = args => execFileSync("git", args, { cwd: bot, encoding: "utf8", windowsHide: true });
  assert(!git(["status", "--porcelain", "--untracked-files=no"]).trim(), "DIRTY_TREE");
  const sources = git(["ls-files", "-z"]).split("\0").filter(f =>
    /^test\/(?:specializer-supervisor|specializer|self-work-bench|self-work-lessons)\.test\.js$/.test(f) ||
    !/^(test|scripts|bench\/hidden)\//.test(f) &&
    (/\.(?:js|cjs)$/.test(f) || /^bench\/specializer-.*\.ps1$/.test(f) || f === "package.json" || /^bench\/cases\/.*\.json$/.test(f)));
  fs.mkdirSync(dir, { mode: 0o700 });
  function put(name, file, text = false) {
    const target = path.join(dir, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const bytes = fs.readFileSync(file);
    if (text) {
      const str = bytes.toString("utf8");
      assert(Buffer.from(str).equals(bytes));
      fs.writeFileSync(target, str.replace(/\r\n/g, "\n"), { flag: "wx" });
    } else fs.writeFileSync(target, bytes, { flag: "wx" });
  }
  for (const name of probeOnly ? probeFiles : sources) put("node-bot/" + name, path.join(bot, name), true);
  for (const lib of probeOnly ? [] : ["node-gyp-build", "tree-sitter", "tree-sitter-javascript", "diff", "undici"]) {
    const folder = path.join(deps, lib);
    for (const name of tree(folder)) {
      if (!/\.(js|cjs|json)$/.test(name) && !/^prebuilds\/win32-x64\/.*\.node$/.test(name)) continue;
      put("node-bot/node_modules/" + lib + "/" + name, path.join(folder, name));
    }
  }
  for (const name of tree(helper)) {
    if (name === ".gitkeep" || name.endsWith(".pdb")) continue;
    assert(/\.(dll|exe|json|py)$/.test(name), "UNKNOWN_HELPER_FILE");
    put("tools/analysis-sandbox/bundle/" + name, path.join(helper, name));
  }
  const raw = JSON.stringify(inventory(dir)) + "\n";
  fs.writeFileSync(path.join(dir, manifest), raw, { flag: "wx" });
  return verify(dir, undefined, probeOnly);
}
if (require.main === module) {
  const [command, dir, helperOrPin, deps] = process.argv.slice(2);
  if (command === "build-probe") console.log(build(path.resolve(dir), path.resolve(helperOrPin), null, true));
  else if (command === "verify-probe" && /^[a-f0-9]{64}$/.test(helperOrPin)) console.log(verify(path.resolve(dir), helperOrPin, true));
  else if (command === "build") console.log(build(path.resolve(dir), path.resolve(helperOrPin), path.resolve(deps)));
  else if (command === "verify" && /^[a-f0-9]{64}$/.test(helperOrPin)) console.log(verify(path.resolve(dir), helperOrPin));
  else throw new Error("Use build OUT HELPER_DIR NODE_MODULES or verify OUT PIN");
}
module.exports = { verify, packaged: () => fs.existsSync(path.join(base, manifest)) };
