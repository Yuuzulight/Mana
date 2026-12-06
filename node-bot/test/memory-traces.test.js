// #1596: golden turn/memory traces (test/traces/). A failure here means
// what reaches the prompt changed: check the diff is intended, then
// re-record with `node test/traces/run.js --update`.
const assert = require("node:assert/strict");
const test = require("node:test");

const { listScenarios, runScenario, readGolden } = require("./traces/harness");

for (const name of listScenarios()) {
  test(`golden trace: ${name}`, async () => {
    const golden = readGolden(name);
    assert.ok(golden, `no golden file for ${name}: run node test/traces/run.js --update`);
    assert.deepStrictEqual(
      await runScenario(name),
      golden,
      `${name} no longer matches its golden trace; if the change is intended, run node test/traces/run.js --update`,
    );
  });
}
