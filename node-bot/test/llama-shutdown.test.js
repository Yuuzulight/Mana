"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { withServer, useTestAdminToken } = require("./helpers");

test("shutdown does not report success or exit while child termination is unconfirmed", async t => {
  const admin = useTestAdminToken();
  const factory = require("../ai/llama-server-runtime");
  const create = factory.createLlamaServerRuntime;
  const entered = Promise.withResolvers(), outcome = Promise.withResolvers();
  t.mock.method(factory, "createLlamaServerRuntime", options => {
    const runtime = create(options);
    runtime.stopAndWait = () => { entered.resolve(); return outcome.promise; };
    return runtime;
  });
  const events = [];
  t.mock.method(require("../../plugins/browser-automation"), "closeSession", async () => events.push("browser"));
  t.mock.method(process, "exit", () => events.push("exit"));
  const app = require("../server").createApp();
  await withServer(app, async base => {
    const response = admin(base + "/admin/shutdown", { method: "POST" });
    await Promise.race([entered.promise, response.then(r => { throw Error("Early response " + r.status); })]);
    assert.deepEqual(events, []);
    outcome.reject(Object.assign(Error("fixture timeout"), { code: "LLAMA_STOP_TIMEOUT" }));
    const result = await response;
    assert.equal(result.status, 503);
    assert.match((await result.json()).error, /Timed out/);
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.deepEqual(events, []);
  });
});
