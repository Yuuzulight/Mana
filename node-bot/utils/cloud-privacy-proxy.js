const path = require("node:path");
const { isIP } = require("node:net");
const { isLocalOrPrivateHost } = require("../ai/local-ai");
const { redactSensitive } = require("./sensitive-text");

const sessions = new Map();
const token = /\[(?:PERSON|EMAIL|PATH|REPO|TERM)_\d+\]/g;
const escape = s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const longest = (a, b) => b.length - a.length;

function closeSession(id) {
  const state = sessions.get(id);
  if (!state) return;
  clearTimeout(state.timer);
  state.forward.clear();
  state.reverse.clear();
  sessions.delete(id);
}

function createStreamRehydrator(restore, json = false) {
  let tail = "";
  return {
    push(chunk) {
      const text = tail + chunk;
      const start = text.lastIndexOf("[");
      tail = start >= 0 && /^\[[A-Z_0-9]{0,30}$/.test(text.slice(start)) ? text.slice(start) : "";
      return restore(text.slice(0, text.length - tail.length), json);
    },
    flush() {
      const result = tail;
      tail = "";
      return result;
    },
  };
}

function walk(value, transform, redactKeys = false) {
  if (typeof value === "string") return transform(value);
  if (Array.isArray(value)) return value.map(v => walk(v, transform, redactKeys));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [
    k, redactKeys && /(?:api[_-]?key|secret|token|passw(?:or)?d|authorization)$/i.test(k)
      ? "[redacted]" : walk(v, transform, redactKeys),
  ]));
}

function createCloudPrivacyProxy(url, options = {}) {
  const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
  // The shared helper also matches DNS names beginning with "10.".
  const local = ((host === "localhost" || isIP(host)) && isLocalOrPrivateHost(host))
    || (isIP(host) === 4 && host.startsWith("127."))
    || (isIP(host) === 6 && /^(?:f[cd]|fe[89ab])/.test(host));
  const settings = local ? {} : {
    ...require("../model-settings-store").createModelSettingsStore().getCloudPrivacy(),
    ...options.cloudPrivacy,
  };
  const enabled = !local && settings.enabled !== false && !/^(false|0|off)$/i.test(process.env.MANA_CLOUD_PRIVACY_PROXY || "");
  const id = options.sessionId;
  const state = (enabled && id && sessions.get(id)) || { forward: new Map(), reverse: new Map(), counts: {} };
  if (enabled && id) {
    sessions.set(id, state);
    clearTimeout(state.timer);
    state.timer = setTimeout(() => closeSession(id), options.idleMs || 900000);
    state.timer.unref();
  }
  // A reply may only reference values actually sent in this request.
  const visible = new Set();
  function restore(text, json = false) {
    if (typeof text !== "string" || !enabled) return text;
    return text.replace(token, key => {
      const original = visible.has(key) && state.reverse.get(key);
      return original ? (json ? JSON.stringify(original).slice(1, -1) : original) : key;
    });
  }
  function protect(body) {
    if (!enabled) return body;
    const secrets = Object.entries(process.env)
      .filter(([k, v]) => /key|password|passwd|secret|token|credential|authorization/i.test(k) && v)
      .map(([, v]) => v);
    if (options.apiKey) secrets.push(options.apiKey);
    const secret = secrets.length && new RegExp(secrets.sort(longest).map(escape).join("|"), "g");
    const hard = s => redactSensitive(secret ? s.replace(secret, "[redacted]") : s);
    const terms = new Map();
    function add(kind, ...values) {
      for (const v of values.flat()) {
        if (typeof v === "string" && v.trim()) terms.set(v.toLowerCase(), kind);
      }
    }
    add("PERSON", settings.ownerName, settings.ownerNames, settings.contactNames, process.env.MANA_OWNER_NAME);
    add("REPO", settings.repoNames, settings.workspaceNames, settings.repoName, settings.workspaceName,
      path.basename(process.cwd()), path.basename(path.resolve(__dirname, "../..")),
      ...[options.workspaceRoot, process.env.MANA_WORKSPACE_ROOT, process.env.GITHUB_WORKSPACE].filter(Boolean).map(p => path.win32.basename(p)));
    add("TERM", settings.customTerms);
    const literals = [...terms.keys()].sort(longest).map(escape);
    const email = /[\w.+%-]+@[\w.-]+\.[a-z]{2,}/i;
    const file = /(?:[a-z]:[\\/]|\\\\|(?<![\w:/])~?\/)(?:[^\s"'<>|,;()[\]{}]+[ ]+(?=[^/\\\s"'<>|,;()[\]{}]+[\\/]))*[^\s"'<>|,;()[\]{}]+/i;
    const pattern = new RegExp(["\\[redacted\\]", email.source, file.source, ...literals].join("|"), "gi");
    function mask(s) {
      return hard(s).replace(pattern, value => {
        if (value === "[redacted]") return value;
        const kind = terms.get(value.toLowerCase()) || (email.test(value) ? "EMAIL" : "PATH");
        if (!state.forward.has(value)) {
          const n = state.counts[kind] = (state.counts[kind] || 0) + 1;
          const key = "[" + kind + "_" + n + "]";
          state.forward.set(value, key);
          state.reverse.set(key, value);
        }
        const key = state.forward.get(value);
        visible.add(key);
        return key;
      });
    }
    function args(raw) {
      if (typeof raw !== "string") return walk(raw, mask, true);
      let parsed;
      try { parsed = JSON.parse(raw); } catch { return mask(raw); }
      return JSON.stringify(walk(parsed, mask, true));
    }
    function message(m) {
      const out = { ...m };
      if (Array.isArray(m.content)) {
        out.content = m.content.map(part => {
          if (part?.type === "image_url" && /^data:image\/[^,]+;base64,/i.test(part.image_url?.url)) return part;
          if (typeof part?.text === "string") return { ...part, text: mask(part.text) };
          return walk(part, mask, true);
        });
      } else if (m.content != null) out.content = m.role === "tool" ? args(m.content) : walk(m.content, mask, true);
      if (m.reasoning_content) out.reasoning_content = mask(m.reasoning_content);
      if (m.tool_calls) out.tool_calls = m.tool_calls.map(call => ({
        ...call, function: { ...call.function, arguments: args(call.function.arguments) },
      }));
      return out;
    }
    function schema(value) {
      if (Array.isArray(value)) return value.map(schema);
      if (!value || typeof value !== "object") return value;
      return Object.fromEntries(Object.entries(value).map(([key, child]) => [
        key, ["description", "title", "examples", "default", "enum"].includes(key)
          ? walk(child, mask) : schema(child),
      ]));
    }
    const result = { ...body };
    if (body.messages) result.messages = body.messages.map(message);
    if (body.tools) result.tools = body.tools.map(tool => {
      if (!tool.function) return tool;
      const fn = { ...tool.function };
      if (fn.description) fn.description = mask(fn.description);
      // Keep structural schema values (types, required names) unchanged.
      if (fn.parameters) fn.parameters = schema(fn.parameters);
      return { ...tool, function: fn };
    });
    if (body.input) result.input = walk(body.input, mask);
    return result;
  }
  function response(data, jsonContent = false) {
    if (!enabled) return data;
    for (const choice of data?.choices || []) {
      if (choice.text) choice.text = restore(choice.text);
      const m = choice.message;
      if (!m) continue;
      if (m.content) m.content = walk(m.content, s => restore(s, jsonContent));
      if (m.reasoning_content) m.reasoning_content = restore(m.reasoning_content);
      for (const call of m.tool_calls || []) {
        if (call.function) call.function.arguments = restore(call.function.arguments, true);
      }
    }
    return data;
  }
  return { enabled, protect, response, restore, createStreamRehydrator: json => createStreamRehydrator(restore, json) };
}

module.exports = { createCloudPrivacyProxy, createStreamRehydrator, closeSession };
