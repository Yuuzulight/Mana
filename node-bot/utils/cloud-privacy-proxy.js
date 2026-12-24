const crypto = require("node:crypto");
const path = require("node:path");
const { providerUrl, localProvider } = require("./provider-url");
const { isSecretKey } = require("../tool-call-log");
const { redactSensitive } = require("./sensitive-text");

const sessions = new Map();
const token = /\[T_[0-9a-f]{8}\]/g;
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
      tail = start >= 0 && /^\[(?:T(?:_[0-9a-f]{0,8})?)?$/.test(text.slice(start)) ? text.slice(start) : "";
      return restore(text.slice(0, text.length - tail.length), json);
    },
    flush() {
      const result = tail;
      tail = "";
      return result;
    },
  };
}

function sensitiveKey(key) {
  return isSecretKey(key) || /(?:api[_-]?key|passphrase|passcode|auth|cookie|bearer|session[_-]?id|private[_-]?key|credential(?:s|Value)?|pwd|access[_-]?code|connection[_-]?string)$/i.test(key);
}

// Collect credentials across the entire request before issuing even one
// reversible token. A tool result can identify a secret quoted earlier.
function redactionPlan(body, options, settings) {
  const secrets = new Set();
  const reserved = new Set();
  function collect(value) {
    if (Number.isFinite(value)) value = String(value);
    if (typeof value === "string" && value) {
      secrets.add(value);
      secrets.add(JSON.stringify(value).slice(1, -1));
    } else if (value && typeof value === "object") Object.values(value).forEach(collect);
  }
  for (const source of [process.env, options, settings]) {
    for (const [name, value] of Object.entries(source)) {
      if (sensitiveKey(name) || /secret|token|password|credential|signature|key|auth[_-]?value/i.test(name)) {
        if (!["sessionId", "secretEnvNames", "maxTokens", "max_tokens"].includes(name)) collect(value);
      }
    }
  }
  for (const name of settings.secretEnvNames || []) collect(process.env[name]);
  function opaque(value) {
    if (value.length < 16 || /\s/.test(value)) return false;
    const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^a-z0-9]/i].filter(re => re.test(value)).length;
    return new Set(value).size >= 10 && (classes >= 3
      || (value.length >= 24 && /[a-z]/.test(value) && /[A-Z0-9]/.test(value)));
  }
  function inspect(value, decode = true, propertyMap = false, inSchema = false) {
    if (typeof value === "string") {
      if (/^data:image\/[^,]+;base64,/i.test(value)) return;
      for (const key of value.match(token) || []) reserved.add(key);
      if (decode && /^\s*[\[{]/.test(value)) {
        let parsed;
        try { parsed = JSON.parse(value); } catch {}
        if (parsed) return inspect(parsed, false);
      }
      const assignment = /\b([a-z][\w.-]*)["']?\s*[:=]\s*(?:(?:Bearer|Basic)\s+)?(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s,;}"']+))/gi;
      for (const [, name, double, single, raw] of value.matchAll(assignment)) {
        const v = double ?? single ?? raw;
        if (sensitiveKey(name) || /secret|credential|password|token|passwd|api[_-]?key/i.test(name)
            || (/^[A-Z][A-Z0-9_]+$/.test(name) && v.length >= 8)
            || (v.length >= 12 && /[a-z]/i.test(v) && /\d/.test(v) && !/[\\/]/.test(v))) collect(v);
      }
      // Mana frames untrusted content with a short body hash. Exclude only
      // the tag name from entropy detection. Known credentials still win.
      const prose = value.replace(/(?<=<\/?)untrusted-[0-9a-f]{12}(?= source="|>)/g, " ");
      for (const [candidate] of prose.matchAll(/[a-z0-9_+-]{16,}={0,2}/gi)) {
        if (opaque(candidate)) collect(candidate);
      }
    } else if (value && typeof value === "object") {
      for (const [key, child] of Object.entries(value)) {
        inspect(key, false);
        if (sensitiveKey(key) || /secret|credential|password|api[_-]?key/i.test(key)
            || (typeof child === "string" && /^[a-z0-9_+=.-]+$/i.test(child) && opaque(child))) {
          // A credential property declaration is not itself a credential.
          // Its example values are sensitive, but its type is shared by other fields.
          if (propertyMap && child && typeof child === "object") {
            for (const field of ["const", "default", "enum", "examples"]) collect(child[field]);
          } else collect(child);
        }
        const schema = inSchema || (value === body && (key === "tools" || key === "response_format"));
        inspect(child, decode, schema && key === "properties" && !propertyMap, schema);
      }
    }
  }
  inspect(body);
  const exact = secrets.size && new RegExp([...secrets].sort(longest).map(escape).join("|"), "g");
  function hard(text) {
    const clean = text.replace(/data:image\/[^,\s]+;base64,[a-z0-9+/=_-]+/gi, "[image withheld]");
    return redactSensitive(exact ? clean.replace(exact, "[redacted]") : clean);
  }
  return { hard, reserved, secrets };
}

function walk(value, transform, redactKeys = false) {
  if (typeof value === "string") return transform(value);
  if (Array.isArray(value)) return value.map(v => walk(v, transform, redactKeys));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [
    redactKeys ? transform(k) : k, redactKeys && sensitiveKey(k)
      ? "[redacted]" : walk(v, transform, redactKeys),
  ]));
}

function createCloudPrivacyProxy(url, options = {}) {
  const local = localProvider(providerUrl(url));
  const settings = local ? {} : {
    ...require("../model-settings-store").createModelSettingsStore().getCloudPrivacy(),
    ...options.cloudPrivacy,
  };
  const enabled = !local && settings.enabled !== false && !/^(false|0|off)$/i.test(process.env.MANA_CLOUD_PRIVACY_PROXY || "");
  const id = options.sessionId;
  const state = (enabled && id && sessions.get(id)) || { forward: new Map(), reverse: new Map() };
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
    visible.clear();
    const { hard, reserved, secrets } = redactionPlan(body, options, settings);
    const terms = new Set();
    function add(...values) {
      for (const v of values.flat()) {
        if (typeof v === "string" && v.trim()) terms.add(v.toLowerCase());
      }
    }
    add(settings.ownerName, settings.ownerNames, settings.contactNames, process.env.MANA_OWNER_NAME);
    add(settings.repoNames, settings.workspaceNames, settings.repoName, settings.workspaceName,
      path.basename(process.cwd()), path.basename(path.resolve(__dirname, "../..")),
      ...[options.workspaceRoot, process.env.MANA_WORKSPACE_ROOT, process.env.GITHUB_WORKSPACE].filter(Boolean).map(p => path.win32.basename(p)));
    add(settings.customTerms);
    const literals = [...terms].sort(longest).map(escape);
    const email = /[\w.+%-]+@[\w.-]+\.[a-z]{2,}/i;
    const file = /(?!(?<=<)\/untrusted-[0-9a-f]{12}>)(?:[a-z]:[\\/]|\\\\|(?<![\w:/])~?\/)(?:[^\s"'<>|,;()[\]{}]+[ ]+(?=[^/\\\s"'<>|,;()[\]{}]+[\\/]))*[^\s"'<>|,;()[\]{}]+/i;
    const quoted = /(?<=["'])(?:[a-z]:[\\/]|\\\\|~?\/)[^"'\r\n[\]]+(?=["'])/i;
    const spaced = /(?:[a-z]:[\\/]|\\\\|(?<![\w:/])~?\/)[^"'<>\r\n,;|()[\]{}]*? [^"'<>\r\n,;|()[\]{}]*?\.[a-z0-9]{1,10}(?=$|[\s"',;)])/i;
    // For unquoted directories there is no extension to mark the end.
    // Stop at punctuation, a new absolute path or a line boundary.
    const filename = /(?:[a-z]:[\\/]|\\\\)[^\s"'<>|,;()[\]{}]+\.[a-z0-9]{1,10}(?=\s|$)/i;
    const directory = /(?:[a-z]:[\\/]|\\\\)[^\s"'<>|,;()[\]{}]+(?: +(?!(?:[a-z]:[\\/]|[\\/]|~\/))[^\s"'<>|,;()[\]{}]+)+/i;
    const pattern = new RegExp(["\\[redacted\\]", token.source, email.source, quoted.source, filename.source, spaced.source, directory.source, file.source, ...literals].join("|"), "gi");
    function mask(s) {
      return hard(s).replace(pattern, value => {
        if (value === "[redacted]" || reserved.has(value)) return value;
        if (!state.forward.has(value) || reserved.has(state.forward.get(value))) {
          let key;
          do {
            key = "[T_" + crypto.randomBytes(4).toString("hex") + "]";
          } while (reserved.has(key) || state.reverse.has(key));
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
          if (part?.image_url || ["image", "image_url", "input_image"].includes(part?.type)) {
            return settings.allowCloudImages === true ? part : { type: "text", text: "[image withheld]" };
          }
          if (typeof part?.text === "string") return { ...walk(part, mask, true), type: part.type };
          return walk(part, mask, true);
        });
      } else if (m.content != null) out.content = m.role === "tool" ? args(m.content) : walk(m.content, mask, true);
      if (m.name) out.name = mask(m.name);
      if (m.reasoning_content) out.reasoning_content = mask(m.reasoning_content);
      if (m.tool_calls) out.tool_calls = m.tool_calls.map(call => ({
        ...call, function: { ...call.function, arguments: args(call.function.arguments) },
      }));
      return out;
    }
    // Hard-filter every schema leaf and key, including extension keywords.
    // Only data fields and dynamic names need reversible substitutions.
    function schema(value, data = false, names = false) {
      if (typeof value === "string") return data ? mask(value) : hard(value);
      if (typeof value === "number" && secrets.has(String(value))) return "[redacted]";
      if (Array.isArray(value)) return value.map(item => schema(item, data));
      if (!value || typeof value !== "object") return value;
      return Object.fromEntries(Object.entries(value).map(([key, child]) => {
        const field = data || (!names && ["description", "title", "examples", "default", "enum", "const", "required"].includes(key));
        const dynamic = !names && ["properties", "patternProperties", "$defs", "definitions"].includes(key);
        return [names || data ? mask(key) : hard(key), schema(child, field, dynamic)];
      }));
    }
    const result = { ...body };
    if (body.messages) result.messages = body.messages.map(message);
    if (body.tools) result.tools = schema(body.tools);
    if (body.response_format) result.response_format = schema(body.response_format);
    if (body.input) result.input = walk(body.input, mask, true);
    if (body.inputs) result.inputs = walk(body.inputs, mask, true);
    if (body.query_prompt) result.query_prompt = mask(body.query_prompt);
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
