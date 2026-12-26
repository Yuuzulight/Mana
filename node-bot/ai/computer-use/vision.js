// Only a clean, complete UIA miss may cross the pixel boundary.
class VisionGrounder {
  async locate() { throw new Error("Local vision disabled"); }
}

class MockVisionGrounder extends VisionGrounder {
  constructor(points) { super(); this.points = points; }
  async locate({ target }) { return Object.hasOwn(this.points, target) ? this.points[target] : null; }
}

function localGrounder(env, adapter) {
  if (env.MANA_WINDOWS_LOCAL_VLM !== "1") return null;
  if (typeof adapter?.locate === "function") return adapter;
  const { MANA_WINDOWS_VLM_ENDPOINT: endpoint, MANA_WINDOWS_VLM_MODEL: model } = env;
  return endpoint && model?.trim()
    ? require("./local-vision-grounder").createLocalVisionGrounder(endpoint, model) : null;
}

async function lookup(call, grounder, method, { hwnd, target, dryRun = false, ...rest }, signal) {
  if (!["click", "type"].includes(method) || !target.trim()) throw new Error("Invalid lookup");
  const { elements, truncated } = await call("snapshot", { hwnd });
  if (truncated !== false || !Array.isArray(elements)) throw new Error("Ambiguous or incomplete lookup");
  const matches = elements.filter(e => e.name === target || e.automationId === target);
  if (matches.length > 1) throw new Error("Ambiguous or incomplete lookup");
  if (matches.length) return call(method, { hwnd, ref: matches[0].ref, dryRun, ...rest });
  // A shared identifier prefix is ambiguous, even for a vision adapter.
  if (elements.filter(e => e.name?.startsWith(target) || e.automationId?.startsWith(target)).length > 1)
    throw new Error("Ambiguous identifier prefix");
  if (dryRun) return { dryRun, resolved: false };
  if (!grounder) throw new Error("Local vision disabled");
  grounder.validateEndpoint?.();
  const frame = await call("capture_window", { hwnd });
  const point = await grounder.locate({ target, frame, signal });
  if (!point || !Number.isSafeInteger(point.x) || !Number.isSafeInteger(point.y) ||
      point.x < 0 || point.y < 0 || point.x >= frame.bounds.width || point.y >= frame.bounds.height)
    throw new Error("Invalid vision point");
  return call(method === "click" ? "click_point" : "type_at_point",
    { hwnd, captureId: frame.captureId, x: point.x, y: point.y, ...rest });
}
module.exports = { lookup, VisionGrounder, MockVisionGrounder, localGrounder };
