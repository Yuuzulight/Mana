// A single LLM-callable tool that lets Mana pick her own Live2D expression
// mid-reply, instead of only ever reacting to reply-emotion.js's coarse
// keyword/emoji-detected state bucket (issue #253). No persisted write and
// no approval-gate needed -- unlike skill__create, picking a transient
// expression for one reply has no lasting effect to review. Same merge
// shape every other tool source uses (ai/tool-source.js's buildToolPolicy).
//
// Deliberately does no validation against a "real" expression list: node-bot
// has no way to know what Live2D model (if any) is currently loaded
// client-side, and expressionForState's existing fuzzy-match
// (live2d-logic.js, both apps) already degrades gracefully on an
// unrecognized name, falling through to the normal state-based preference
// list exactly as if this tool had never been called.
const EXPRESSION_TOOL_PREFIX = "expression__";
const MAX_EXPRESSION_NAME_CHARS = 40;
const REACTIVE_MOTION_CLIPS = Object.freeze([
  "barge_in_flinch",
  "thinking_tilt",
  "laugh_bounce",
  "idle_fidget",
]);

const TOOL_SCHEMAS = [
  {
    type: "function",
    function: {
      name: `${EXPRESSION_TOOL_PREFIX}set`,
      description:
        "Set your own Live2D facial expression for this reply, when a specific expression fits better than automatic mood detection would guess (e.g. a wink, a smirk, a specific named expression you know this model has). Optional -- most replies don't need this; automatic detection already handles ordinary excited/angry/sad/disgusted reactions.",
      parameters: {
        type: "object",
        properties: {
          name: {
            type: "string",
            description:
              "The expression's name, matched case-insensitively against whatever expressions the currently-loaded Live2D model actually has. If it doesn't match anything, this is silently ignored and automatic detection is used instead.",
          },
        },
        required: ["name"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: `${EXPRESSION_TOOL_PREFIX}play_motion`,
      description:
        "Trigger a reactive Live2D body/head motion clip such as barge_in_flinch, thinking_tilt, laugh_bounce, or idle_fidget.",
      parameters: {
        type: "object",
        properties: {
          clip: {
            type: "string",
            description:
              "Reactive motion clip name (e.g. barge_in_flinch, thinking_tilt, laugh_bounce, idle_fidget).",
          },
        },
        required: ["clip"],
      },
    },
  },
];

function isExpressionToolName(name) {
  return typeof name === "string" && name.startsWith(EXPRESSION_TOOL_PREFIX);
}

function createExpressionToolSource() {
  function listToolSchemas() {
    return TOOL_SCHEMAS;
  }

  async function executeTool(qualifiedName, args) {
    const action = qualifiedName.slice(EXPRESSION_TOOL_PREFIX.length);
    if (action === "play_motion") {
      const clip = String(args?.clip || args?.name || "")
        .trim()
        .toLowerCase()
        .slice(0, MAX_EXPRESSION_NAME_CHARS);
      if (!clip || !/^[a-z0-9_-]{1,40}$/.test(clip)) {
        throw new Error("clip is required");
      }
      return JSON.stringify({
        ok: true,
        motion: clip,
        file: `${clip}.motion3.json`,
        preset: REACTIVE_MOTION_CLIPS.includes(clip),
      });
    }
    if (action !== "set") {
      throw new Error(`unknown expression tool: ${qualifiedName}`);
    }
    const name = String(args?.name || "").trim().slice(0, MAX_EXPRESSION_NAME_CHARS);
    if (!name) {
      throw new Error("name is required");
    }
    return JSON.stringify({ ok: true, expression: name });
  }

  return { listToolSchemas, executeTool, isKnownToolName: isExpressionToolName };
}

module.exports = {
  EXPRESSION_TOOL_PREFIX,
  REACTIVE_MOTION_CLIPS,
  TOOL_SCHEMAS,
  MAX_EXPRESSION_NAME_CHARS,
  isExpressionToolName,
  createExpressionToolSource,
};
