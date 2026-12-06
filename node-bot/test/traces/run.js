#!/usr/bin/env node
// #1596: check (or with --update, rewrite) the golden turn/memory traces.
// See harness.js. The same check runs in the suite as
// test/memory-traces.test.js.
const { isDeepStrictEqual } = require("node:util");
const { listScenarios, runScenario, readGolden, writeGolden, goldenPath } = require("./harness");

async function main(argv) {
  const update = argv.includes("--update");
  const filter = argv.filter((a) => !a.startsWith("--"));
  const names = listScenarios(filter);
  if (!names.length) {
    console.error(`No scenarios match ${filter.join(", ")}`);
    return 1;
  }
  let failed = 0;
  for (const name of names) {
    const trace = await runScenario(name);
    if (update) {
      writeGolden(name, trace);
      console.log(`updated ${goldenPath(name)}`);
      continue;
    }
    const golden = readGolden(name);
    if (!golden) {
      console.log(`MISSING ${name}: no golden file (run with --update to record one)`);
      failed += 1;
    } else if (!isDeepStrictEqual(golden, trace)) {
      console.log(`CHANGED ${name}: the trace no longer matches ${goldenPath(name)}`);
      console.log("  Check the change is intended, then run: node test/traces/run.js --update");
      failed += 1;
    } else {
      console.log(`ok      ${name}`);
    }
  }
  return failed ? 1 : 0;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e) => {
    console.error(e);
    process.exit(1);
  },
);
