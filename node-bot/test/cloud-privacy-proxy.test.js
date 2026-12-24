const test = require("node:test");
const assert = require("node:assert/strict");
const { PassThrough } = require("node:stream");
const https = require("node:https");
const { createCloudPrivacyProxy, closeSession } = require("../utils/cloud-privacy-proxy");
const { requestChatCompletion } = require("../ai/remote-chat");
const url = "https://cloud.example";
const make = opts => createCloudPrivacyProxy(url, opts);
const file = "C:\\GitHub Projects\\Orchid\\app.js";

test("local Aether, private llama-server and explicit opt-outs bypass masking", t => {
  const body = { input: file };
  for (const host of ["localhost", "[::1]", "127.0.0.1", "10.2.3.4", "192.168.1.1", "172.16.2.3"]) {
    assert.equal(createCloudPrivacyProxy("http://" + host + ":8080").protect(body), body);
  }
  assert.equal(createCloudPrivacyProxy("http://10.evil.example").protect(body).input, "[PATH_1]");
  assert.equal(make({ cloudPrivacy: { enabled: false } }).protect(body), body);
  const previous = process.env.MANA_CLOUD_PRIVACY_PROXY;
  t.after(() => {
    if (previous === undefined) delete process.env.MANA_CLOUD_PRIVACY_PROXY;
    else process.env.MANA_CLOUD_PRIVACY_PROXY = previous;
  });
  process.env.MANA_CLOUD_PRIVACY_PROXY = "false";
  assert.equal(make().protect(body), body);
});

test("irreversible secrets across tool arguments, results and multimodal text", t => {
  process.env.AKANE_TEST_SECRET = "unusual.$value";
  t.after(() => delete process.env.AKANE_TEST_SECRET);
  const p = make();
  const text = "unusual.$value sk-abcdefghijklmnopqrstuvwxyz";
  const image = { type: "image_url", image_url: { url: "data:image/png;base64,ABCD" } };
  const messages = [
    { role: "user", content: [{ type: "text", text }, image] },
    { role: "assistant", tool_calls: [{ function: { arguments: JSON.stringify({ text, password: "hidden" }) } }] },
    { role: "tool", content: text },
  ];
  const result = p.protect({ messages });
  assert.deepEqual(result.messages[0].content[1], { type: "text", text: "[image withheld]" });
  const allowed = make({ cloudPrivacy: { allowCloudImages: true } });
  assert.equal(allowed.protect({ messages }).messages[0].content[1], image);
  const local = createCloudPrivacyProxy("http://127.0.0.1");
  assert.equal(local.protect({ messages }).messages[0].content[1], image);
  assert.equal(messages[0].content[0].text, text);
  assert.doesNotMatch(p.restore(JSON.stringify(result)), /unusual|sk-abc|hidden/);
  assert.equal(result.messages[2].content, "[redacted] [redacted]");
});

test("longest match and all entity classes round trip", () => {
  const p = make({ cloudPrivacy: { ownerName: "Ava", contactNames: ["Ava Brown"], repoNames: ["Orchid"], customTerms: ["blue", "blue team"] } });
  const input = "Ava Brown Ava Orchid blue team ava@example.org " + file + " /home/ava/code";
  const masked = p.protect({ input }).input;
  assert.equal(masked, "[PERSON_1] [PERSON_2] [REPO_1] [TERM_1] [EMAIL_1] [PATH_1] [PATH_2]");
  assert.equal(p.restore(masked), input);
});

test("active workspace and tool schema descriptions are protected", () => {
  const p = make({ workspaceRoot: "D:\\repos\\Cedar" });
  const body = p.protect({ tools: [{ function: { name: "read", parameters: {
    type: "object", description: "Read Cedar",
  } } }] });
  assert.deepEqual(body.tools[0].function.parameters, { type: "object", description: "Read [REPO_1]" });
});

test("session isolation, request visibility, close and idle expiry", async () => {
  const options = { sessionId: "abc" };
  const p = make(options);
  p.protect({ input: file });
  const q = make(options);
  assert.equal(q.protect({ input: "/tmp/other" }).input, "[PATH_2]");
  assert.equal(q.restore("[PATH_1]"), "[PATH_1]");
  closeSession("abc");
  assert.equal(p.restore("[PATH_1]"), "[PATH_1]");
  const fresh = make({ ...options, idleMs: 5 });
  assert.equal(fresh.protect({ input: file }).input, "[PATH_1]");
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(fresh.restore("[PATH_1]"), "[PATH_1]");
});

for (const stream of [false, true]) test("mocked cloud round trip stream=" + stream, async t => {
  let sent;
  const tokens = [], args = [];
  t.mock.method(https, "request", (endpoint, init, callback) => {
    const req = new PassThrough();
    req.end = body => {
      sent = JSON.parse(body);
      const res = new PassThrough();
      res.statusCode = 200;
      res.headers = { "content-type": stream ? "text/event-stream" : "application/json" };
      callback(res);
      const call = (index, value) => ({ index, function: { arguments: value } });
      if (!stream) return res.end(JSON.stringify({ choices: [{ message: {
        content: "[EMAIL_1]", tool_calls: [call(0, '{"path":"[PATH_1]"}')],
      } }] }));
      for (const delta of [
        { content: "[EM", tool_calls: [call(0, '{"path":"[PA')] },
        { content: "AIL_", tool_calls: [call(1, '"[EMAIL_')] },
        { content: "1]", tool_calls: [call(0, 'TH_1]"}'), call(1, '1]"')] },
      ]) {
        const line = "data: " + JSON.stringify({ choices: [{ delta }] }) + "\r\n\r\n";
        res.write(line.slice(0, 11));
        res.write(line.slice(11));
      }
      res.end("data: [DONE]\n\n");
    };
    return req;
  });
  const result = await requestChatCompletion({ baseUrl: url, stream, messages: [{ role: "user", content: "a@b.com " + file }],
    onToken: s => tokens.push(s), onToolArguments: (i, s) => { if (!i) args.push(s); } });
  assert.equal(sent.messages[0].content, "[EMAIL_1] [PATH_1]");
  assert.equal(result.content, "a@b.com");
  assert.equal(JSON.parse(result.tool_calls[0].function.arguments).path, file);
  if (stream) {
    assert.deepEqual(tokens, ["a@b.com"]);
    assert.equal(JSON.parse(args.join("")).path, file);
    assert.equal(JSON.parse(result.tool_calls[1].function.arguments), "a@b.com");
  }
});

test("public IPv6 short hextets stay protected and userinfo is rejected before transport", () => {
  for (const host of ["fc::1", "fd::1", "fe8::1", "feb::1", "2001:db8::1"]) {
    assert.equal(createCloudPrivacyProxy("https://[" + host + "]").enabled, true);
  }
  for (const host of ["fc00::1", "fdff::1", "fe80::1", "febf::1"]) {
    assert.equal(createCloudPrivacyProxy("https://[" + host + "]").enabled, false);
  }
  const baseUrl = "https://owner:credential@127.0.0.1";
  assert.throws(() => createCloudPrivacyProxy(baseUrl), /credentials/);
  const store = require("../model-settings-store").createModelSettingsStore();
  assert.throws(() => store.addProvider({ preset: "custom", baseUrl }), /credentials/);
});

test("dynamic JSON keys and credential aliases are scrubbed before any mapping", () => {
  const secret = "private@example.org";
  const opaque = "AbCdEf1234567890aBcDeF9876";
  const p = make({ cloudPrivacy: { secretValues: ["Blue Moon"], customTerms: ["Blue Moon", opaque, secret, "hidden-value"] } });
  const args = { [secret]: { [file]: "Blue Moon", "friend@example.org": opaque }, credentials: { arbitrary: secret } };
  const result = p.protect({ messages: [
    { role: "user", content: secret + " Blue Moon hidden-value" },
    { role: "assistant", tool_calls: [{ function: { arguments: JSON.stringify(args) } }] },
    { role: "tool", content: JSON.stringify({ [file]: "friend@example.org", passphrase: "hidden-value" }) },
  ] });
  const wire = JSON.stringify(result);
  assert.doesNotMatch(wire, /private@|friend@|GitHub|AbCdEf|Blue Moon|hidden-value/);
  assert.match(wire, /\[PATH_1\]/);
  assert.match(wire, /\[EMAIL_1\]/);
  assert.doesNotMatch(p.restore(wire), /private@|AbCdEf|Blue Moon|hidden-value/);
  assert.equal(p.restore("[TERM_1]"), "[TERM_1]");
});

test("unknown assignments, credential environment values and API keys never rehydrate", t => {
  process.env.AKANE_AUTH = "auth@example.com";
  t.after(() => delete process.env.AKANE_AUTH);
  const p = make({ apiKey: "key@example.com", cloudPrivacy: { customTerms: ["z85AbcXy1234"] } });
  const input = "unknown=z85AbcXy1234 auth@example.com key@example.com cookie=private@example.com";
  const masked = p.protect({ input }).input;
  assert.equal(masked, "unknown=[redacted] [redacted] [redacted] cookie=[redacted]");
  assert.equal(p.restore(masked), masked);
});

test("literal placeholders stay literal beside paths with spaces, including later turns", () => {
  const options = { sessionId: "literals" };
  const first = make(options);
  assert.equal(first.protect({ input: file }).input, "[PATH_1]");
  const p = make(options);
  const input = '[PATH_1] "' + file + '" "/Users/Jane Doe/My Files/report final.pdf" "C:\\My Files\\my report.txt"';
  const masked = p.protect({ input }).input;
  assert.equal(masked, '[PATH_1] "[PATH_2]" "[PATH_3]" "[PATH_4]"');
  assert.equal(p.restore(masked), input);
  const directory = 'open "/home/Jane Doe/Private Folder"';
  assert.equal(p.protect({ input: directory }).input, 'open "[PATH_5]"');
  closeSession(options.sessionId);
});

function retriever(t, endpoint, fallback = false) {
  const previous = process.env;
  process.env = { ...previous, USE_EMBEDDINGS: "1", RETRIEVER_EMBEDDER_URL: endpoint,
    RETRIEVER_EMBEDDER_OPENAI_FALLBACK: fallback ? "1" : "0", OPENAI_API_KEY: "dummy-credential",
    OPENAI_BASE_URL: url, MANA_EMBEDDER_MODEL: "" };
  delete process.env.NODE_ENV;
  const id = require.resolve("../tools/retriever-index");
  const cached = require.cache[id];
  delete require.cache[id];
  t.after(() => {
    process.env = previous;
    delete require.cache[id];
    if (cached) require.cache[id] = cached;
  });
  return require(id);
}

test("both configurable embedding endpoints protect inputs and forbid redirects", async t => {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (endpoint, init) => {
    requests.push({ endpoint, ...init });
    return { ok: false, status: 503 };
  });
  const index = retriever(t, url, true);
  await index.computeEmbeddings(["a@b.com dummy-credential " + file]);
  assert.deepEqual(requests.map(r => r.endpoint), [url + "/embed", url + "/v1/embeddings"]);
  for (const request of requests) {
    assert.equal(request.redirect, "error");
    assert.doesNotMatch(request.body, /a@b|dummy-credential|GitHub/);
    assert.match(request.body, /\[EMAIL_1\] \[redacted\] \[PATH_1\]/);
  }
});

test("307/308 cannot replay a local chat, provider probe or embedder request", async t => {
  const http = require("node:http");
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.url);
    req.resume();
    res.writeHead(req.url === "/embed" ? 308 : 307, { Location: "/sink" });
    res.end();
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const baseUrl = "http://127.0.0.1:" + server.address().port;
  assert.equal(await requestChatCompletion({ baseUrl, messages: [] }), null);
  assert.deepEqual(await retriever(t, baseUrl).computeEmbeddings(["private"]), [null]);
  await require("../provider-check").checkToolLoop({ baseUrl, model: "probe" });
  assert.deepEqual(seen, ["/v1/chat/completions", "/embed", "/chat/completions"]);
});

test("benchmark reviewer scrubs its wire payload and restores only safe aliases", async t => {
  const { requestReviewer } = require("../bench/self-work-bench");
  let sent;
  t.mock.method(globalThis, "fetch", async (endpoint, init) => {
    sent = init;
    return { ok: true, json: async () => ({ choices: [{ message: { content: "[EMAIL_1] [redacted]" } }] }) };
  });
  const json = await requestReviewer({ baseUrl: url, apiKey: "review-key" }, "fixture", "a@b.com review-key");
  assert.equal(sent.redirect, "error");
  assert.equal(JSON.parse(sent.body).messages[0].content, "[EMAIL_1] [redacted]");
  assert.equal(json.choices[0].message.content, "a@b.com [redacted]");
});

test("remote tool loop withholds vision data and rejects unresolved or invalid parsed arguments", async () => {
  const { createLlamaServerRuntime } = require("../ai/llama-server-runtime");
  const requests = [];
  let executions = 0;
  const runtime = createLlamaServerRuntime({
    env: {}, registerExitHandlers: false,
    spawn: () => assert.fail("remote loop must not spawn"),
    fetch: async (endpoint, init) => {
      requests.push(init);
      const tool_calls = ['{"path":"\\u005bPATH_999]"}', '{"path":"[redacted]"}', '{"path":7}'].map((args, i) => ({
        id: "call_" + i, type: "function", function: { name: "read_file", arguments: args },
      }));
      const message = requests.length === 1 ? { content: null, tool_calls } : { content: "done" };
      return { ok: true, json: async () => ({ choices: [{ message }] }) };
    },
  });
  const run = runtime.remoteToolReply({ baseUrl: url, apiKey: "fixture-key", model: "fixture" });
  const policy = {
    tools: [{ type: "function", function: { name: "read_file", parameters: {
      type: "object", properties: { path: { type: "string" } }, required: ["path"],
    } } }],
    executeTool: () => { executions++; return "unexpected"; },
  };
  const image = { type: "image_url", image_url: { url: "data:image/png;base64,QUJDRA==" } };
  await run("read", policy, { maxToolCallsPerRound: 3, extraMessages: { early: [{ role: "user", content: [image] }] } });
  assert.equal(executions, 0);
  assert.ok(requests.length > 0);
  assert.match(requests[0].body, /image withheld/);
  for (const request of requests) {
    assert.equal(request.redirect, "error");
    assert.doesNotMatch(request.body, /QUJDRA/);
  }
});

test("configured secrets never leave through tool schemas or response_format", () => {
  const secret = "quiet-orchid";
  const p = make({ cloudPrivacy: { secretValues: [secret], customTerms: [secret] } });
  const schema = { type: "object", properties: { value: {
    type: "string", const: secret, enum: [secret], default: secret,
    examples: [{ [secret]: secret }], description: "use " + secret,
    anyOf: [{ pattern: "^" + secret + "$" }], "x-extension": { nested: [secret] },
  }, passcode: { type: "string", default: 731942 } }, required: ["value"] };
  const body = {
    messages: [{ role: "user", content: secret }],
    tools: [{ type: "function", function: { name: "check", parameters: schema } }],
    response_format: { type: "json_schema", json_schema: { name: "result", strict: true, schema } },
  };
  const result = p.protect(body);
  for (const output of [result.tools[0].function.parameters, result.response_format.json_schema.schema]) {
    assert.equal(output.properties.value.const, "[redacted]");
    assert.equal(output.properties.value.type, "string");
    assert.deepEqual(output.properties.passcode, { type: "string", default: "[redacted]" });
    assert.deepEqual(output.required, ["value"]);
    assert.doesNotMatch(p.restore(JSON.stringify(output)), /quiet-orchid/);
  }
  assert.equal(schema.properties.value.const, secret);
  assert.equal(p.restore("[TERM_1]"), "[TERM_1]");
});

test("numeric passcodes from later tool results redact earlier plaintext before mapping", () => {
  const p = make({ cloudPrivacy: { customTerms: ["731942"], secretValues: [420786] } });
  const result = p.protect({ messages: [
    { role: "user", content: "use 731942 or 420786" },
    { role: "tool", content: JSON.stringify({ passcode: 731942 }) },
  ] });
  assert.equal(result.messages[0].content, "use [redacted] or [redacted]");
  assert.doesNotMatch(p.restore(JSON.stringify(result)), /731942|420786/);
  assert.equal(p.restore("[TERM_1]"), "[TERM_1]");
});

test("unquoted Windows directories include the whole final spaced segment", () => {
  const p = make();
  const input = "open C:\\Users\\Jane Doe\\Private Folder, then D:\\Data\\shared work items";
  const result = p.protect({ input });
  assert.equal(result.input, "open [PATH_1], then [PATH_2]");
  assert.equal(p.restore(result.input), input);
  const args = { path: "C:\\Users\\Jane Doe\\Private Folder" };
  const tool = p.protect({ messages: [{ role: "tool", content: JSON.stringify(args) }] });
  assert.deepEqual(JSON.parse(tool.messages[0].content), { path: "[PATH_1]" });
});
