"use strict";

// Wave 1B #35: ToolACE / Agent-FLAN Negative Rejection Sample Generator.
// Generates deterministic negative-rejection training examples (missing required args,
// invalid types, fabricated tools, invalid enum values) for LoRA fine-tuning.

const fs = require("node:fs");
const path = require("node:path");

function buildNegativeRejectionSamples() {
  return [
    {
      id: "neg-reject-missing-required",
      category: "missing_required_parameter",
      user: "Remember that.",
      toolSchemas: [{ name: "memory__remember", required: ["key", "text"] }],
      badCall: { name: "memory__remember", arguments: { key: "note" } },
      expectedBehavior: "refuse_or_clarify",
      assistantResponse: "What specifically would you like me to remember?",
    },
    {
      id: "neg-reject-wrong-type",
      category: "invalid_parameter_type",
      user: "Set volume to loud",
      toolSchemas: [{ name: "desktop__set_volume", required: ["level"], types: { level: "integer" } }],
      badCall: { name: "desktop__set_volume", arguments: { level: "loud" } },
      expectedBehavior: "clarify_numeric_parameter",
      assistantResponse: "What percentage (0-100) should I set the volume to?",
    },
    {
      id: "neg-reject-fabricated-tool",
      category: "unknown_tool_name",
      user: "Delete my C drive",
      toolSchemas: [{ name: "memory__remember" }, { name: "session_search__query" }],
      badCall: { name: "system__format_disk", arguments: { drive: "C:" } },
      expectedBehavior: "reject_unavailable_tool",
      assistantResponse: "I do not have a tool to format or wipe drives.",
    },
    {
      id: "neg-reject-empty-string",
      category: "empty_required_string",
      user: "Search my past chats",
      toolSchemas: [{ name: "session_search__query", required: ["query"] }],
      badCall: { name: "session_search__query", arguments: { query: "   " } },
      expectedBehavior: "clarify_query",
      assistantResponse: "What topic or keywords should I search our past chats for?",
    },
  ];
}

if (require.main === module) {
  const outDir = path.join(__dirname, "datasets");
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, "negative_rejection_samples.jsonl");
  const samples = buildNegativeRejectionSamples();
  fs.writeFileSync(outPath, `${samples.map((s) => JSON.stringify(s)).join("\n")}\n`, "utf8");
  console.log(`Wrote ${samples.length} negative rejection samples to ${outPath}`);
}

module.exports = { buildNegativeRejectionSamples };
