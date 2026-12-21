"use strict";
const path = require("node:path");
const { createSelfWork } = require("./self-work");
const { createAgentFailureProposals } = require("./agent-failure-proposals");

function createLocalAgentHost({ dataDir, ...options }) {
  const proposals = createAgentFailureProposals({
    file: path.join(dataDir, "agent-failure-proposals.json"), approvalGate: options.approvalGate,
  });
  try {
    const { localAgent } = createSelfWork({ ...options, localAgentOnly: true, onAgentFailure: proposals.onAgentFailure });
    if (typeof localAgent !== "function") throw new Error("Local agent unavailable");
    return { localAgent, proposals };
  } catch (error) {
    proposals.close();
    throw error;
  }
}
module.exports = { createLocalAgentHost };
