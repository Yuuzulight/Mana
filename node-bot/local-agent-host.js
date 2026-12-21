"use strict";
const path = require("node:path");
const { createSelfWork } = require("./self-work");
const { createAgentFailureProposals } = require("./agent-failure-proposals");

function createLocalAgentHost({ dataDir, ...options }) {
  const proposals = createAgentFailureProposals({
    file: path.join(dataDir, "agent-failure-proposals.json"), approvalGate: options.approvalGate,
  });
  const { localAgent } = createSelfWork({ ...options, localAgentOnly: true, onAgentFailure: proposals.onAgentFailure });
  if (typeof localAgent !== "function") throw new Error("Local agent unavailable");
  return { localAgent, proposals };
}
module.exports = { createLocalAgentHost };
