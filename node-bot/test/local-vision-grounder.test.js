const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { existsSync } = require("node:fs");
const { createClient, executable } = require("../ai/computer-use/client");
const { lookup, localGrounder } = require("../ai/computer-use/vision");
const { createLocalVisionGrounder } = require("../ai/computer-use/local-vision-grounder");

const target = "center of the light blue Count button";
const frame = { bounds: { width: 1, height: 1 },
  png: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" };
const pixel = { status: "unique", unit: "pixel", x: 0, y: 0 };
const reply = point => JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify(point) } }] });

async function stub(t, handler) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return "http://localhost:" + server.address().port + "/v1/chat/completions";
}

test("reject nonlocal or ambiguous endpoints and mismatched PNG", async () => {
  for (const host of ["example.org", "localhost.example.org", "127.1", "localhost@127.0.0.1", "[::]", "0.0.0.0"]) {
    await assert.rejects(createLocalVisionGrounder("http://" + host + "/v1/chat/completions", "stub")
      .locate({ target, frame }), /loopback/);
  }
  await assert.rejects(createLocalVisionGrounder("", "stub").locate({ target,
    frame: { ...frame, bounds: { width: 2, height: 1 } } }), /dimensions/);
});

test("invalid endpoint blocks capture and HTTP only after a complete UIA miss", async t => {
  const request = t.mock.method(http, "request", () => assert.fail("unexpected HTTP request"));
  const grounder = localGrounder({ MANA_WINDOWS_LOCAL_VLM: "1", MANA_WINDOWS_VLM_MODEL: "stub",
    MANA_WINDOWS_VLM_ENDPOINT: "http://example.org/v1/chat/completions" });
  const calls = [];
  const elements = [];
  const rpc = (method, args) => {
    calls.push(method);
    if (method === "snapshot") return { elements, truncated: false };
    if (method === "capture_window") return frame;
    return args.ref;
  };
  const run = () => lookup(rpc, grounder, "click", { hwnd: "1", target });
  await assert.rejects(run(), /loopback/);
  assert.deepEqual(calls, ["snapshot"]);
  elements.push({ name: target, ref: "button" });
  assert.equal(await run(), "button");
  assert.deepEqual(calls, ["snapshot", "snapshot", "click"]);
  assert.equal(request.mock.callCount(), 0);
});

test("HTTP errors, redirects, timeout and malformed points never dispatch", async t => {
  let send, requests = 0;
  const endpoint = await stub(t, (req, res) => { requests++; req.resume(); send(res); });
  const grounder = createLocalVisionGrounder(endpoint, "stub", 300);
  let actions = 0;
  const rpc = method => {
    if (method === "snapshot") return { elements: [], truncated: false };
    if (method === "capture_window") return frame;
    actions++;
  };
  const run = () => lookup(rpc, grounder, "click", { hwnd: "1", target });
  for (const body of ["bad", reply(pixel).replace("unique", "ambiguous"), reply(pixel).replace("stop", "length"),
    reply(pixel).replace("0,", "1e999,"), reply({ ...pixel, x: 1 }), reply({ ...pixel, y: -1 }),
    reply({ ...pixel, unit: "normalized", y: 1.1 }), reply({ ...pixel, x: 0.2 }),
    reply({ ...pixel, x: "0" }), reply({ ...pixel, extra: 1 }), reply({ ...pixel, unit: "other" })]) {
    send = res => res.end(body);
    await assert.rejects(run(), /Invalid/);
  }
  const before = requests;
  send = res => res.writeHead(302, { Location: endpoint }).end();
  await assert.rejects(run(), /HTTP/);
  assert.equal(requests, before + 1);
  send = res => res.end("x".repeat(70000));
  await assert.rejects(run());
  send = () => {};
  await assert.rejects(run(), /timeout/);
  assert.equal(actions, 0);
});

test("explicit units, unique answer, opt-in and cancellation", async t => {
  let body = reply(pixel);
  const endpoint = await stub(t, (req, res) => { req.resume(); res.end(body); });
  const env = { MANA_WINDOWS_VLM_ENDPOINT: endpoint, MANA_WINDOWS_VLM_MODEL: "stub" };
  assert.equal(localGrounder(env), null);
  const adapter = localGrounder({ ...env, MANA_WINDOWS_LOCAL_VLM: "1" });
  const locate = signal => adapter.locate({ target, frame, signal });
  assert.deepEqual(await locate(), { x: 0, y: 0 });
  body = reply({ ...pixel, unit: "grid1000", x: 1000 });
  assert.deepEqual(await locate(), { x: 0, y: 0 });
  body = reply({ ...pixel, unit: "grid1000", x: 1001 });
  await assert.rejects(locate(), /Invalid/);
  const { choices } = JSON.parse(reply(pixel));
  body = JSON.stringify({ choices: choices.concat(choices) });
  await assert.rejects(locate(), /Invalid/);
  await assert.rejects(locate(AbortSignal.abort()), { name: "AbortError" });
});

test("private childless canvas verifies local HTTP click", { skip: !existsSync(executable) }, async t => {
  const real = process.env.MANA_TEST_PRIVATE_VLM === "1";
  const endpoint = real ? "http://127.0.0.1:18947/v1/chat/completions" : await stub(t, async (req, res) => {
    let data = "";
    for await (const chunk of req) data += chunk;
    const body = JSON.parse(data);
    assert.equal(body.response_format.json_schema.strict, true);
    const [image, text] = body.messages[1].content;
    assert.match(image.image_url.url, /^data:image\/png;base64,iVBOR/);
    assert.ok(text.text.includes(target));
    const png = Buffer.from(image.image_url.url.split(",")[1], "base64");
    res.end(reply({ status: "unique", unit: "normalized",
      x: 40 / (png.readUInt32BE(16) - 1), y: 24 / (png.readUInt32BE(20) - 1) }));
  });
  const adapter = localGrounder({ MANA_WINDOWS_LOCAL_VLM: "1", MANA_WINDOWS_VLM_ENDPOINT: endpoint,
    MANA_WINDOWS_VLM_MODEL: real ? "qwen35" : "stub" });
  const { call, close } = createClient({ fixture: true });
  t.after(close);
  const { fixturePid, pid } = await call("ping");
  assert.ok(fixturePid && fixturePid !== pid);
  const { hwnd } = (await call("list_windows")).find(w => w.pid === fixturePid && w.title === "Mana alternate");
  await call("focus_window", { hwnd });
  const before = await call("fixture_state");
  assert.equal(before.canvasChildren, 0);
  assert.equal(before.active, hwnd);
  const stats = { real, fixturePid, hwnd };
  async function time(key, fn) {
    const start = performance.now();
    try { return await fn(); } finally { stats[key] = performance.now() - start; }
  }
  const rpc = (key, args) => {
    assert.equal(args.hwnd, hwnd);
    assert.ok(["snapshot", "capture_window", "click_point"].includes(key));
    return time(key, () => call(key, args));
  };
  const locate = input => time("http", async () => stats.point = await adapter.locate(input));
  try {
    await time("total", () => lookup(rpc, { locate }, "click", { hwnd, target }));
    const after = await call("fixture_state");
    stats.delta = after.canvasClicks - before.canvasClicks;
    assert.equal(stats.delta, 1);
    assert.equal(after.messages - before.messages, 2);
  } finally { t.diagnostic(JSON.stringify(stats)); }
});
