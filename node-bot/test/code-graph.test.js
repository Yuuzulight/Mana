const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createCodeGraph } = require("../utils/code-graph");
const { createCodingToolSource } = require("../ai/coding-tool-source");

function fixture(t) {
  const cache = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "graph-"));
  const root = path.join(cache, "repo");
  fs.mkdirSync(root);
  const graph = createCodeGraph(root, cache);
  t.after(() => { graph.close(); fs.rmSync(cache, { recursive: true }); });
  return { graph, cache, root, write: (file, text) => fs.writeFileSync(path.join(root, file), text) };
}

test("incremental hashes repair unchanged callers on addition, ambiguity and deletion", t => {
  const { graph, root, write } = fixture(t);
  const git = (...args) => require("node:child_process").execFileSync("git", args, { cwd: root });
  git("init", "-q");
  write("main.js", "function main() { leaf(); }");
  git("add", "main.js");
  git("-c", "user.name=test", "-c", "user.email=test@example.org", "commit", "-qm", "fixture");
  assert.equal(graph.refresh(), 1);
  assert.equal(graph.refresh(), 0);
  write("leaf.js", "function leaf() {}");
  const callees = () => graph.query("callees", { symbol: "main" }).results.map(r => r.name);
  assert.deepEqual(callees(), ["leaf"]);
  write("other.js", "function leaf() {}");
  assert.deepEqual(callees(), []);
  fs.unlinkSync(path.join(root, "other.js"));
  assert.deepEqual(callees(), ["leaf"]);
  write("main.js", "function main() {}");
  assert.deepEqual(callees(), []);
});

test("reverse traversal handles imports, inheritance, references, calls and cycles", t => {
  const { graph, write } = fixture(t);
  write("a.js", "class Base {}\nclass Child extends Base {}\nfunction left(){ right(); return Child; }\nfunction right(){ left(); }");
  write("b.js", "import { Base } from './a';");
  const rows = graph.query("blast_radius", { symbol: "Base" }).results;
  assert.deepEqual(rows.map(r => r.kind).sort(), ["calls", "extends", "imports", "references"]);
  assert.equal(rows.find(r => r.name === "right").depth, 3);
  assert.equal(graph.query("callers", { symbol: "left" }).results[0].name, "right");
});

test("tools cap fanout, reject traversal and omit linked and ignored files", async t => {
  const { root, cache, write } = fixture(t);
  write("a.js", "function leaf() {}\n" + Array.from({ length: 35 }, (_, i) => "function fn" + i + "(){leaf()}").join("\n"));
  const outside = path.join(cache, "outside");
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "hidden.js"), "function hidden(){ leaf() }");
  fs.symlinkSync(outside, path.join(root, "link"), "junction");
  const source = createCodingToolSource({ editors: { getWorkspace: () => ({ path: root }) }, graphCache: cache, includeAciTools: true });
  assert.equal(source.listToolSchemas().filter(s => s.function.name.startsWith("coding__graph_")).length, 3);
  const run = async args => JSON.parse(await source.executeTool("coding__graph_callers", args));
  const result = await run({ symbol: "leaf" });
  assert.equal(result.results.length, 30);
  assert.equal(result.truncated, true);
  for (const file of ["../a.js", "/a.js", "C:\\a.js", ".git/a.js"]) assert.equal((await run({ symbol: "leaf", file })).status, "error");
  assert.deepEqual(JSON.parse(await source.executeTool("coding__graph_callees", { symbol: "hidden" })).results, []);
});
