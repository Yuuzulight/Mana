const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { diagnose, describe } = require("../utils/edit-diagnostics");

test("one-based JS, TS and JSON locations including CRLF and end of input", () => {
  for (const [file, source, expected] of [
    ["a.js", "// x\r\nconst a = ;", "2:11"],
    ["b.ts", "const b: number = ;", "1:19"],
    ["c.json", '{\r\n "x": }', "2:7"],
    ["d.json", '{"x":', "1:6"],
    ["e.json", '{"x":1,}', "1:8"],
  ]) {
    const start = performance.now();
    const error = diagnose(file, source);
    assert.ok(performance.now() - start < 1000);
    assert.ok(describe(error).startsWith(file + ":" + expected + ":"), describe(error));
  }
});

test("parses without executing code or resolving modules", () => {
  for (const [file, source] of [
    ["a.cjs", "throw Error('never run');"],
    ["a.mjs", "import x from 'missing'; await x();"],
    ["a.ts", "export const n: number = 1;"],
    ["a.tsx", "const v = <span />;"],
    ["a.jsx", "export default <div />;"],
    ["a.json", '{"n":1}'],
    ["a.md", "const = ;"],
  ]) assert.equal(diagnose(file, source), null);
});

test("model sees applied TS diagnostic, cannot test until repair, and gets JSON rejection coordinates", async t => {
  const { createSelfWork } = require("../self-work");
  const root = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "mana-repair-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = "node-bot/util.ts";
  fs.mkdirSync(path.join(root, "node-bot"));
  fs.writeFileSync(path.join(root, file), "const n: number = 1;\n");
  let runs = 0;
  const runner = createSelfWork({
    repoRoot: root, ramPercent: () => 50, onEvent: () => {},
    runTests: async () => { runs++; return { exitCode: 0, output: "ok" }; },
    runLoop: async (_, policy) => {
      const call = (name, args) => policy.executeTool(name, args);
      await call("self_work__read", { path: file });
      await call("self_work__plan", { steps: ["Fix n", "Test n"], files: [file + ": implementation", "node-bot/x.json: new config"] });
      const edit = args => call("coding__propose_edit", args);
      await assert.rejects(edit({ path: "node-bot/x.json", new_text: '{"x":}' }), /x.json:1:6/);
      assert.equal(fs.existsSync(path.join(root, "node-bot/x.json")), false);
      const result = JSON.parse(await edit({ path: file, old_text: "1;", new_text: ";" }));
      assert.equal(result.applied, true);
      assert.match(result.error, /util.ts:1:19/);
      assert.equal(fs.readFileSync(path.join(root, file), "utf8"), "const n: number = ;\n");
      assert.match(await call("coding__run_tests", {}), /util.ts:1:19/);
      assert.equal(runs, 0);
      await edit({ path: "node-bot/x.json", new_text: '{"n":1}' });
      assert.match(await call("coding__run_tests", {}), /util.ts:1:19/);
      assert.equal(runs, 0);
      await edit({ path: file, old_text: " = ;", new_text: " = 2;" });
      await call("coding__run_tests", {});
      return { content: "done" };
    },
  });
  const result = await runner.bench({ number: 1, title: "Fix n", body: "" }, root);
  assert.equal(result.error, undefined);
  assert.equal(runs, 1);
});
