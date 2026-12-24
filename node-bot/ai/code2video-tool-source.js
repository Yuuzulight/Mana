const { createRunner } = require("../tools/code2video-runner");

function schema(action, description, properties) {
  return { type: "function", function: {
    name: "code2video__" + action, description,
    parameters: { type: "object", properties, required: Object.keys(properties), additionalProperties: false },
  } };
}

const schemas = [
  schema("render", "Render a silent procedural scene into Videos. Read skill code2video first. Write packed RGB24 frames to stdout. Even dimensions 16–1920, 9–30 fps, 1–30 whole seconds, at most 180 million pixels total.", {
    prompt: { type: "string", maxLength: 500 }, language: { type: "string", enum: ["node", "python"] },
    script: { type: "string", maxLength: 32000 }, width: { type: "integer" }, height: { type: "integer" },
    fps: { type: "integer" }, duration: { type: "integer" },
  }),
  schema("contact_sheet", "Attach one chronological 3x3 PNG preview of a rendered video to this chat for visual review.", {
    id: { type: "string" },
  }),
];

function createCode2VideoToolSource({ runner = createRunner(), onSheet } = {}) {
  return {
    listToolSchemas: () => schemas,
    isKnownToolName: name => schemas.some(s => s.function.name === name),
    async executeTool(name, args) {
      try {
        if (name === "code2video__render") {
          const { id, seconds } = await runner.render(args);
          return JSON.stringify({ status: "ok", id, seconds, url: "/videos/" + id });
        }
        if (name === "code2video__contact_sheet") {
          const chart = await runner.contactSheet(args.id);
          if (onSheet) await onSheet(chart);
          return JSON.stringify({ status: "ok", ...(onSheet ? { attached: true } : { chart }) });
        }
        throw new Error("Unknown code2video tool");
      } catch (error) {
        return JSON.stringify({ status: "error", error: error.message });
      }
    },
  };
}

module.exports = { createCode2VideoToolSource };
