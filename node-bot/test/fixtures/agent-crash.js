// Child process exits deliberately between the external effect and its acknowledgement.
const fs = require("node:fs");
const path = require("node:path");
const { createApprovalGate } = require("../../approval-gate");
const { createSelfWork } = require("../../self-work");
const [config, dataDir] = process.argv.slice(2);
if (config && dataDir) {
  const { req, binding } = JSON.parse(fs.readFileSync(config, "utf8"));
  const gate = createApprovalGate({ dataDir });
  const browser = {
    listToolSchemas: () => [{ function: { name: "browser_automation__snapshot" } }],
    observeBound: async () => ({ status: "ok", target: binding.id, source: "browser", text: "fixture" }),
    prepareBoundButton: async () => dispatch => dispatch(() => {
      fs.writeFileSync(path.join(dataDir, "effect"), "once", { flag: "wx", flush: true });
      process.exit(76);
    }),
  };
  const localRuntime = { async runToolAwareReply(_, policy) {
    await policy.executeTool("browser_automation__snapshot", {});
    const press = policy.executeTool("run__press_button", {});
    await new Promise(resolve => setImmediate(resolve));
    const [pending] = gate.listPending();
    await gate.decide(pending.id, "allow-once");
    await press;
  } };
  const handle = createSelfWork({ localAgentOnly: true, localRuntime, approvalGate: gate,
    env: { ...process.env, MANA_LOCAL_ONLY: "1" }, reviewEdit: async () => null,
    localSources: { browser, sessionId: "fixture", binding } }).localAgent(req);
  fs.writeFileSync(path.join(dataDir, "checkpoint"), handle.checkpoint);
}
