const assert = require("node:assert/strict");
const test = require("node:test");
const { createSelfWork } = require("../self-work");

test("bench-only mode never opens draft storage or registers publication", () => {
  const api = createSelfWork({
    benchOnly: true,
    publicationDbPath: __filename + "/invalid.sqlite",
    approvalGate: { registerExecutor() { assert.fail("publication registered"); } },
  });
  assert.deepEqual(Object.keys(api), ["bench"]);
  assert.equal(typeof api.bench, "function");
});

test("ordinary self-work still requires valid draft storage", () => {
  assert.throws(() => createSelfWork({ publicationDbPath: __filename + "/invalid.sqlite" }),
    { code: /^(EEXIST|ENOTDIR)$/ });
});
