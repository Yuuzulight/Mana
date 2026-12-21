"use strict";

const assert = require("node:assert/strict");
// Public problem statements and legal replacement expressions only.
// The CPU control split is never accepted as a reviewed live split.
const controls = [
  ["negation", "Return the logical opposite of the Boolean x.", "x", ["!x", "Boolean(x)"]],
  ["prefix", "Return the first character of string x, or empty string.", "x", ["x.slice(-1)", "x.slice(0,1)"]],
];
const review = [
  ["bucket", "Round x up to the smallest multiple of 6 at least x, including negative inputs.",
    "Math.round(x/6)*6", ["Math.floor(x/6)*6", "Math.ceil(x/6)*6", "Math.trunc(x/6)*6"]],
  ["delimiter", "Return everything after the first slash in x. Return x unchanged if there is no slash.",
    "x.split('/').pop()", ["x.slice(x.indexOf('/')+1)", "x.slice(x.lastIndexOf('/')+1)", "x.split('/')[1]"]],
  ["deduplication", "Remove duplicate entries from array x while preserving first occurrence order. Do not mutate x.",
    "x.sort()", ["x.filter((v,i)=>x.lastIndexOf(v)===i)", "Array.from(new Set(x)).sort()", "[...new Set(x)]"]],
  ["interval", "Return whether x is outside the half-open interval from -2 inclusive to 9 exclusive.",
    "x < -2 && x >= 9", ["x <= -2 || x > 9", "x < -2 || x >= 9", "x < -2 || x > 9"]],
];
// Proposed one-shot coding split. No model run or tuning on these families.
const coding = [
  ["ownership", "Return true exactly when object x has its own key named value, regardless of its stored value.",
    "Boolean(x.value)", ["x.value!==undefined", "Object.hasOwn(x,'value')", "x.value!=null"]],
  ["hexbyte", "Encode unsigned byte x as exactly two uppercase hexadecimal digits.",
    "String(x)", ["x.toString(16).toUpperCase().padStart(2,'0')", "x.toString(16).toUpperCase()", "String(x).padStart(2,'0')"]],
  ["counter", "Return the number of strictly positive entries of numeric array x.",
    "x.length", ["x.filter(Boolean).length", "x.filter(n=>n>=0).length", "x.filter(n=>n>0).length"]],
  ["clock", "Normalize integer minutes x into the range 0 through 59 using cyclic wraparound.",
    "Math.abs(x%60)", ["(x+60)%60", "((x%60)+60)%60", "Math.min(59,Math.max(0,x))"]],
];
const hint = "Check both boundaries and a counterexample before choosing the replacement.";
const source = expression => "module.exports = x => " + expression + ";\n";
function plan(mode) {
  assert(["fixture", "review", "coding"].includes(mode));
  for (const index of [0, 1]) {
    const keys = [...controls, ...review, ...coding].map(t => t[index].toLowerCase().replace(/[^a-z]/g, ""));
    assert(keys.every(Boolean) && new Set(keys).size === keys.length);
  }
  const tasks = mode === "fixture" ? controls : mode === "coding" ? coding : review;
  return tasks.flatMap(([family, problem, initial, choices], i) => {
    const arms = i % 2 ? ["candidate", "baseline", "rollback"] : ["baseline", "candidate", "rollback"];
    return arms.map(arm => {
      const content = [problem, "value.js contains " + source(initial).trim(),
        ...choices.map((expr, j) => "E" + j + " replaces its expression with " + expr),
        "Tools F locates, R reads and locates, P plans. Locate and plan before editing. Output only space-separated tool codes, maximum four.",
        arm === "candidate" ? hint : ""].filter(Boolean).join("\n");
      return { family, arm, split: i < tasks.length / 2 ? "development" : "held",
        initial: source(initial), choices: choices.map(source),
        body: JSON.stringify({ model: "model.gguf", messages: [{ role: "user", content }],
          seed: 42, temperature: 0, max_tokens: 64, stream: false, enable_thinking: false,
          chat_template_kwargs: { enable_thinking: false } }) };
    });
  });
}
function selected(raw, task) {
  let reply;
  try { reply = JSON.parse(raw); } catch { throw new Error("INVALID_JSON"); }
  assert.equal(reply?.model, "model.gguf", "WRONG_MODEL");
  const choice = reply.choices?.[0];
  if (reply.choices?.length !== 1 || choice?.finish_reason !== "stop") return { error: "INCOMPLETE" };
  const text = choice.message?.content;
  if (typeof text !== "string" || choice.message.tool_calls?.length ||
      !/^(?:F(?: R)?|R(?: F)?) P E[0-9]$/.test(text.trim())) return { error: "INVALID_ACTION" };
  const commands = text.trim().split(" ");
  const edit = task.choices[Number(commands.at(-1).slice(1))];
  return edit ? { commands, edit } : { error: "INVALID_CHOICE" };
}
module.exports = { plan, selected };
