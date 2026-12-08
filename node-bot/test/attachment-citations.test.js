const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { createAttachmentSources, normalizeAttachmentCitations, stripAttachmentMarkers } = require("../utils/attachment-citations");

test("citation sources preserve PDF page numbers and exact Whisper timestamps", () => {
  const sources = createAttachmentSources();
  sources.addPdf("/private/report.pdf", ["", "Second-page proof", "", "Confirmation"]);
  sources.addAudio("C:\\Private\\interview.mp3", [
    { startMs: -1, endMs: 100, text: "invalid" },
    { startMs: 810, endMs: 2050, text: "Timed quote" },
    { startMs: 3000, endMs: 3000, text: "invalid" },
    { startMs: "12000", endMs: 14000, text: "invalid" },
  ]);
  assert.match(sources.prompt(), /"report\.pdf" \(page 2\)/);
  assert.match(sources.prompt(), /"report\.pdf" \(page 4\)/);
  assert.match(sources.prompt(), /"interview\.mp3" \(810–2050 ms\)/);
  assert.doesNotMatch(sources.prompt(), /private|invalid/i);

  const result = sources.resolve("Confirmed. [[attachment:a3]] [[attachment:A1]] [[attachment:A3]] [[attachment:A99]]");
  assert.equal(result.reply, "Confirmed. [Attachment 1] [Attachment 2] [Attachment 1]");
  assert.deepEqual(result.citations, [
    { id: "A3", filename: "interview.mp3", excerpt: "Timed quote", kind: "audio", startMs: 810, endMs: 2050 },
    { id: "A1", filename: "report.pdf", excerpt: "Second-page proof", kind: "pdf", page: 2 },
  ]);
});

test("citation excerpts and count are bounded, and unrelated replies are unchanged", () => {
  const sources = createAttachmentSources();
  sources.addPdf("large.pdf", Array.from({ length: 100 }, () => "x".repeat(4000)));
  assert.ok(sources.prompt().length < 14000);
  assert.equal(sources.resolve("No citations.").reply, "No citations.");
  assert.equal(sources.resolve("No citations.").citations.length, 0);
  const { citations } = sources.resolve(Array.from({ length: 100 }, (_, index) => `[[attachment:A${index + 1}]]`).join(""));
  assert.equal(citations.length, 12);
  assert.equal(citations[0].excerpt.length, 1000);
  assert.equal(stripAttachmentMarkers("Done. [[attachment:A1]]").trim(), "Done.");
});

test("persisted citation metadata excludes unsafe locations, paths, and secrets", () => {
  const valid = { id: "A1", filename: "/private/report.pdf", excerpt: "password: keep-it-secret", kind: "pdf", page: 4 };
  assert.deepEqual(normalizeAttachmentCitations([
    { ...valid, page: "2" },
    valid,
    valid,
    { ...valid, id: "A2", kind: "audio", startMs: 500, endMs: 200 },
  ]), [{ ...valid, filename: "report.pdf", excerpt: "password: [redacted]" }]);
});

test("reopening a chat restores the citations for the selected reply version", async (t) => {
  const { createAcpMemoryStore } = require("../acp-memory-store");
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "mana-citation-history-"));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const store = createAcpMemoryStore({ dataDir });
  const source = { id: "A1", filename: "meeting.wav", excerpt: "Confirmed", kind: "audio", startMs: 81, endMs: 1220 };
  await store.appendTurn({
    sessionId: "citation-test",
    user: "Can you quote the meeting?",
    assistant: "Confirmed. [Attachment 1]",
    attachmentCitations: [source],
  });
  assert.deepEqual(createAcpMemoryStore({ dataDir }).getSession("citation-test").turns[0].attachmentCitations, [source]);
  store.addTurnVersion("citation-test", 0, { assistant: "An alternate reply." });
  assert.equal(store.getSession("citation-test").turns[0].attachmentCitations, undefined);
  store.setTurnVersion("citation-test", 0, 0);
  assert.deepEqual(store.getSession("citation-test").turns[0].attachmentCitations, [source]);
});

test("an approved PDF emits a real page citation and keeps marker syntax out of streamed speech", async (t) => {
  const { withServer, useTestAdminToken } = require("./helpers");
  const { createApprovalGate } = require("../approval-gate");
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "mana-citation-approval-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "meeting.pdf");
  await fs.copyFile(path.join(__dirname, "../../plugins/document-reader/test/fixtures/chromium-mixed.pdf"), file);
  const approvalGate = createApprovalGate({ dataDir: path.join(directory, "approvals") });
  const fetch = useTestAdminToken();
  let replies = 0;
  const app = require("../server").createApp({
    approvalGate,
    buildAssistantReply: async (prompt, _screen, context, _profile, _session, _mode, _preset, _meta, onSentence) => {
      replies++;
      assert.match(prompt, /Mana Reading Test/);
      assert.match(context, /\[\[attachment:A1\]\] "meeting\.pdf" \(page 1\)/);
      assert.doesNotMatch(context, /mana-citation-approval-/);
      onSentence("This is the Mana Reading Test. [[attachment:A1]]");
      return "This is the Mana Reading Test. [[attachment:A1]] [[attachment:A99]]";
    },
  });

  await withServer(app, async (baseUrl) => {
    const options = { sessionId: "citation-pdf-test", documents: [file], source: "typed" };
    const post = (endpoint, body) => fetch(baseUrl + endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const approval = await (await post("/documents/preflight", options)).json();
    assert.equal(approval.status, "pending");
    assert.equal(replies, 0);
    await approvalGate.decide(approval.requestIds[0], "allow-once");
    const response = await post("/reply/stream", { ...options, requireDocumentApproval: true });
    const events = (await response.text()).trim().split("\n").map(JSON.parse);
    assert.equal(replies, 1);
    assert.equal(events.find((event) => event.type === "sentence").text, "This is the Mana Reading Test.");
    const final = events.find((event) => event.type === "final");
    assert.equal(final.reply, "This is the Mana Reading Test. [Attachment 1]");
    assert.equal(final.attachmentCitations.length, 1);
    assert.equal(final.attachmentCitations[0].filename, "meeting.pdf");
    assert.equal(final.attachmentCitations[0].page, 1);
    assert.match(final.attachmentCitations[0].excerpt, /^Mana Reading Test/);
  });
});
