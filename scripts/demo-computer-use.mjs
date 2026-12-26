import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import os from "node:os";
import { createClient } from "../node-bot/ai/computer-use/client.js";

const benchmark = process.argv.includes("--benchmark");
const start = performance.now();
const client = createClient({ fixture: true });
const samples = { snapshot: [], click: [], type: [], focus_window: [] };
const round = value => Number(value.toFixed(3));
async function run(method, params, measure = false) {
  const before = performance.now();
  const result = await client.call(method, params);
  const elapsed = performance.now() - before;
  if (!benchmark) console.log(method, round(elapsed), "ms");
  if (measure) samples[method].push(round(elapsed));
  return result;
}

try {
  const { pid, fixture } = await run("ping");
  assert.equal(fixture, true);
  const windows = await run("list_windows");
  assert.ok(windows.every(w => w.pid === pid));
  const { hwnd } = windows.find(w => w.title === "Mana fixture");
  const other = windows.find(w => w.title === "Mana alternate").hwnd;
  const state = () => client.call("fixture_state");
  let last = "";
  for (let i = 0; i < (benchmark ? 28 : 1); i++) {
    const measure = i >= 3;
    await run("focus_window", { hwnd: other });
    assert.equal((await state()).active, other);
    await run("focus_window", { hwnd }, measure);
    assert.equal((await state()).active, hwnd);
    const { elements } = await run("snapshot", { hwnd }, measure);
    const edit = elements.find(e => e.automationId === "input");
    const button = elements.find(e => e.automationId === "count");
    assert.equal(edit.value, last);
    assert.equal(edit.focused, true);
    assert.equal(button.name, "Count");
    assert.equal(elements.filter(e => e.controlType === "Edit").length, 1);
    const text = "Mana \u2605 " + i;
    await run("type", { hwnd, ref: edit.ref, text }, measure);
    assert.equal((await state()).text, text);
    last = text;
    if (!benchmark) {
      for (const key of ["Ctrl+A", "Enter", "Escape"]) {
        await run("hotkey", { hwnd, ref: edit.ref, key });
        const s = await state();
        if (key === "Ctrl+A") assert.equal(s.selected, text);
        else assert.equal(key === "Enter" ? s.enters : s.escapes, 1);
      }
    }
    await run("click", { hwnd, ref: button.ref }, measure);
    assert.equal((await state()).clicks, i + 1);
  }
  assert.equal((await client.call("ping")).pid, pid);
} finally {
  await client.close();
}
const elapsedMs = round(performance.now() - start);
if (!benchmark) {
  console.log("Verified demo including startup and cleanup", elapsedMs, "ms");
  assert.ok(elapsedMs < 30000);
} else {
  const results = {};
  for (const [method, ms] of Object.entries(samples)) {
    const sorted = [...ms].sort((a, b) => a - b);
    results[method] = { median: sorted[12], p95: sorted[23], ms };
    console.log(method, "median", sorted[12], "p95", sorted[23], "ms");
  }
  const report = {
    date: new Date().toISOString(), node: process.version, windows: os.release(),
    fixture: "Private desktop, in-process WinForms UIA, active window on harness thread",
    timing: "Node call through decoded reply in ms, 3 warmups then 25 samples, nearest rank. State checks excluded.",
    elapsedMs, results,
  };
  writeFileSync(new URL("../node-bot/ai/computer-use/benchmark.json", import.meta.url), JSON.stringify(report, null, 2) + "\n");
}
