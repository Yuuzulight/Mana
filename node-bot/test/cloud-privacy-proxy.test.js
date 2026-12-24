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
  assert.equal(result.messages[0].content[1], image);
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
