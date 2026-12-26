import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import os from "node:os";
import { createClient } from "../node-bot/ai/computer-use/client.js";

import { lookup, MockVisionGrounder } from "../node-bot/ai/computer-use/vision.js";

const benchmark = process.argv.includes("--benchmark");
const compareFocus = process.argv.includes("--compare-focus");
assert.ok(!benchmark || !compareFocus, "Run the focus diagnostic separately");
const start = performance.now();
const client = createClient({ fixture: true, compareFocus });
const samples = { snapshot: [], click: [], type: [], focus_window: [], toggle: [], select: [], scroll: [], capture_window: [], click_point: [] };
const round = value => Number(value.toFixed(3));
let childPid;

async function run(method, params, verify, measure = false) {
  const before = performance.now();
  const result = await client.call(method, params);
  const reply = performance.now() - before;
  if (verify) await verify(result, await client.call("fixture_state"));
  const ms = round(performance.now() - before);
  if (!benchmark) console.log(method, ms, "ms", result.phases ?? "");
  if (measure) samples[method].push({ ms, reply: round(reply), ...result.phases });
  return result;
}

try {
  const { pid, fixture, fixturePid } = await run("ping");
  assert.equal(fixture, true);
  assert.notEqual(fixturePid, pid);
  assert.ok(Number.isSafeInteger(fixturePid) && fixturePid > 0);
  childPid = fixturePid;
  const windows = await run("list_windows");
  assert.equal(windows.length, 2);
  assert.ok(windows.every(w => w.pid === fixturePid));
  const { hwnd } = windows.find(w => w.title === "Mana fixture");
  const other = windows.find(w => w.title === "Mana alternate").hwnd;
  let last = "";
  for (let i = 0; i < (benchmark ? 26 : 1); i++) {
    const measure = benchmark;
    if (i === 0) await run("focus_window", { hwnd: other }, (_, s) => assert.equal(s.active, other), measure && i === 0);
    await run("focus_window", { hwnd }, (_, s) => assert.equal(s.active, hwnd), measure && i > 0);
    let edit, button, controls;
    await run("snapshot", { hwnd }, ({ elements }, s) => {
      controls = elements;
      edit = elements.find(e => e.automationId === "input");
      button = elements.find(e => e.automationId === "count");
      assert.equal(s.text, last);
      assert.equal(edit.value, s.text);
      assert.ok(edit.focused && s.focused);
      assert.equal(button.name, "Count");
      assert.equal(elements.filter(e => e.controlType === "Edit").length, 1);
    }, measure);
    const text = "Mana \u2605 " + i;
    await run("type", { hwnd, ref: edit.ref, text }, (_, s) => assert.equal(s.text, text), measure);
    last = text;
    if (!benchmark) {
      for (const key of ["Ctrl+A", "Enter", "Escape"]) {
        await run("hotkey", { hwnd, ref: edit.ref, key }, (_, s) => {
          if (key === "Ctrl+A") assert.equal(s.selected, text);
          else assert.equal(key === "Enter" ? s.enters : s.escapes, 1);
        });
      }
    }
    const ref = id => controls.find(e => e.automationId === id || e.name === id).ref;
    await run("toggle", { hwnd, ref: ref("check") }, (_, s) => assert.equal(s.enabled, i % 2 === 0), measure);
    const index = 1 + i % 2;
    await run("select", { hwnd, ref: ref("Row " + index) }, (_, s) => assert.equal(s.index, index), measure);
    await run("scroll", { hwnd, ref: ref("items"), direction: i % 2 ? "up" : "down" },
      (_, s) => assert.equal(s.top, 1 - i % 2), measure);
    await run("click", { hwnd, ref: button.ref }, (_, s) => assert.equal(s.clicks, i + 1), measure);
    await run("focus_window", { hwnd: other }, (_, s) => {
      assert.equal(s.active, other);
      assert.equal(s.canvasChildren, 0);
    });
    if (!benchmark) await run("snapshot", { hwnd: other }, snapshot => {
      assert.deepEqual(snapshot.elements, []);
      assert.equal(snapshot.truncated, false);
    });
    const frame = await run("capture_window", { hwnd: other }, (f, s) => {
      const png = Buffer.from(f.png, "base64");
      assert.equal(png.subarray(0,8).toString("hex"), "89504e470d0a1a0a");
      assert.equal(png.readUInt32BE(16), s.canvasBounds.width);
      assert.equal(png.readUInt32BE(20), s.canvasBounds.height);
      assert.deepEqual(f.bounds, s.canvasBounds);
      assert.equal(f.dpi, s.canvasDpi);
    }, measure);
    const point = { x: 40, y: 24 };
    if (benchmark) {
      await run("click_point", { hwnd: other, captureId: frame.captureId, ...point }, (r, s) => {
        assert.equal(r.delivery, "client");
        assert.equal(s.canvasClicks, i + 1);
        assert.equal(s.messages, (i + 1) * 2);
      }, true);
    } else {
      const mock = new MockVisionGrounder({ counter: point, editor: { x: 40, y: 72 } });
      const click = await lookup(run, mock, "click", { hwnd: other, target: "counter" });
      assert.equal(click.delivery, "client");
      assert.equal((await client.call("fixture_state")).canvasClicks, 1);
      const typed = await lookup(run, mock, "type", { hwnd: other, target: "editor", text: "fallback \u2605" });
      assert.equal(typed.delivery, "client");
      const state = await client.call("fixture_state");
      assert.equal(state.canvasText, "fallback \u2605");
      assert.equal(state.canvasClicks, 1);
      assert.equal(state.messages, 14);
    }
  }
  const end = await client.call("ping");
  assert.equal(end.pid, pid);
  assert.equal(end.fixturePid, fixturePid);
} finally {
  await client.close();
  // Verify the owned UI process also exited on its controller pipe EOF.
  if (childPid) {
    const deadline = performance.now() + 2000;
    for (;;) {
      try { process.kill(childPid, 0); }
      catch (error) {
        if (error.code === "ESRCH") break;
        throw error;
      }
      assert.ok(performance.now() < deadline, "Fixture did not exit");
      await delay(10);
    }
  }
}
const elapsedMs = round(performance.now() - start);
if (!benchmark) {
  console.log("Verified demo including startup and cleanup", elapsedMs, "ms");
  assert.ok(elapsedMs < 30000);
} else {
  const results = {};
  for (const [method, rows] of Object.entries(samples)) {
    assert.equal(rows.length, 26);
    const cold = rows.shift().ms;
    const metrics = {};
    for (const key of Object.keys(rows[0])) {
      const values = rows.map(row => row[key]);
      const sorted = [...values].sort((a, b) => a - b);
      metrics[key] = { median: sorted[12], p95: sorted[23], values };
    }
    const { ms, ...detail } = metrics;
    results[method] = { cold, median: ms.median, p95: ms.p95, ms: ms.values, detail };
    console.log(method, "median", ms.median, "p95", ms.p95, "ms");
  }
  const report = {
    date: new Date().toISOString(), node: process.version, windows: os.release(),
    fixture: "Separate WinForms process, pinned PID and two HWNDs, private non-input desktop",
    timing: "Node call through independent state RPC and assertions in ms. Capture and point click use the childless canvas. First call per method (cold focus moves to alternate, warm focus returns), then 25 samples, nearest rank. Detail includes reply-only and helper phases.",
    elapsedMs, results,
  };
  writeFileSync(new URL("../node-bot/ai/computer-use/benchmark.json", import.meta.url), JSON.stringify(report, null, 2) + "\n");
}
