"use strict";
const path = require("node:path");
const { createApprovalGate } = require("../../approval-gate");
const { createAgentFailureProposals } = require("../../agent-failure-proposals");
const dataDir = process.argv[2];
const gate = createApprovalGate({ dataDir });
let host;
process.on("message", async ({ op, event, id }) => {
  try {
    let result;
    if (op === "open") {
      host = createAgentFailureProposals({ file: path.join(dataDir, "drafts.json"), approvalGate: gate });
      result = "owner";
    } else if (op === "insert") result = await host.onAgentFailure(event);
    else if (op === "review") result = host.review(id);
    else if (op === "revoke") result = await host.rollback(id);
    else if (op === "approve") result = await gate.decide(id, "allow-once");
    else throw Error("Unknown command");
    await new Promise(resolve => setImmediate(resolve));
    process.send({ result, rows: host.list(), pending: gate.listPending() });
  } catch (e) { process.send({ error: e.message }); }
});
process.send("ready");
