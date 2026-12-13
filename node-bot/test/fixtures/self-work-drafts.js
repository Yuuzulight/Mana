const assert = require("node:assert/strict");
const path = require("node:path");
const { createApprovalGate } = require("../../approval-gate");
const { DRAFT_APPROVAL } = require("../../self-work-drafts");

const originUrl = "https://github.com/x/y.git";
const isDraftCreate = (args) => args[0] === "api" && args.includes("POST") && args.includes("repos/x/y/pulls");
const draftFields = (args) => Object.fromEntries(args.filter((_, i) => ["-f", "-F"].includes(args[i - 1]))
  .map((field) => [field.slice(0, field.indexOf("=")), field.slice(field.indexOf("=") + 1)]));

function fakePull(cwd, args, git) {
  const { base, head, draft } = draftFields(args);
  const repo = { full_name: "x/y" };
  return {
    state: "open",
    draft: draft === "true",
    html_url: "https://github.com/x/y/pull/8",
    head: { sha: git(cwd, "rev-parse", `refs/heads/${head}`), ref: head, repo },
    base: { ref: base, repo },
  };
}

function approvingDrafts(repos) {
  const gate = createApprovalGate({ dataDir: path.join(repos.base, "draft-approvals") });
  const request = gate.requestApproval;
  gate.requestApproval = async (type, options) => {
    const pending = await request(type, { ...options, wait: false });
    if (type !== DRAFT_APPROVAL || pending.status !== "pending") return pending;
    assert.equal(options.forceReview, true);
    return gate.decide(pending.requestId, "allow-once");
  };
  return gate;
}

function fakeGitOrigin(cmd, args) {
  return cmd === "git" && args[0] === "remote" && args[1] === "get-url" && args.includes("--all")
    ? { code: 0, stdout: originUrl, stderr: "" }
    : null;
}

function useLocalOrigin(cmd, args, cwd, git) {
  if (cmd !== "git" || !["push", "ls-remote"].includes(args[0]) || !args.includes(originUrl)) return args;
  const url = git(cwd, "remote", "get-url", "origin");
  return args.map((arg) => arg === originUrl ? url : arg);
}

module.exports = { approvingDrafts, fakeGitOrigin, useLocalOrigin, isDraftCreate, draftFields, fakePull };
