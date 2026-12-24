const http = require('node:http');
const https = require('node:https');

const MAX_RESPONSE_BYTES = 1024 * 1024;

function completionUrl(baseUrl) {
  const url = new URL(baseUrl);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Chat endpoint must be an HTTP(S) URL without embedded credentials');
  }
  let base = url.pathname;
  while (base.endsWith('/')) base = base.slice(0, -1);
  url.pathname = base + (base.endsWith('/v1') ? '/chat/completions' : '/v1/chat/completions');
  return url;
}

// OpenAI emits one JSON data line per event. Each tool has an independent
// argument stream, and indices may alternate between consecutive events.
function completionStream(privacy, config) {
  let pending = '', content = '', usage;
  const calls = new Map();
  const text = privacy.createStreamRehydrator();
  function emit(value) {
    content += value;
    if (value) config.onToken?.(value);
  }
  function argument(call, value) {
    call.function.arguments += value;
    if (value) config.onToolArguments?.(call.index, value);
  }
  function line(raw) {
    if (!raw.startsWith('data:')) return;
    const payload = raw.slice(5).trim();
    if (!payload || payload === '[DONE]') return;
    const event = JSON.parse(payload);
    usage = event.usage ?? usage;
    const delta = event.choices?.[0]?.delta;
    if (delta?.content) emit(text.push(delta.content));
    for (const part of delta?.tool_calls || []) {
      const index = part.index ?? 0;
      if (!calls.has(index)) calls.set(index, {
        index, type: 'function', function: { name: '', arguments: '' },
        stream: privacy.createStreamRehydrator(true),
      });
      const call = calls.get(index);
      if (part.id) call.id = part.id;
      call.function.name += part.function?.name || '';
      argument(call, call.stream.push(part.function?.arguments || ''));
    }
  }
  return {
    push(chunk) {
      const lines = (pending + chunk).split('\n');
      pending = lines.pop();
      lines.forEach(line);
    },
    finish() {
      line(pending);
      emit(text.flush());
      const result = { content: content.trim(), usage };
      if (calls.size) result.tool_calls = [...calls.values()].map(call => {
        argument(call, call.stream.flush());
        delete call.stream;
        return call;
      });
      return result;
    },
  };
}

function requestChatCompletion(config) {
  const url = completionUrl(config.baseUrl);
  const transport = url.protocol === 'https:' ? https : http;
  const timeoutMs = Math.min(120000, Math.max(100, Number(config.timeoutMs) || 30000));
  const privacy = require('../utils/cloud-privacy-proxy').createCloudPrivacyProxy(url, config);
  const body = JSON.stringify(privacy.protect({
    model: config.model, messages: config.messages, max_tokens: config.maxTokens, temperature: 0.7,
    ...(config.stream ? { stream: true } : {}),
    ...(config.tools ? { tools: config.tools } : {}),
  }));
  return new Promise(resolve => {
    let settled = false;
    let timer;
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const req = transport.request(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}) },
    }, res => {
      if (res.statusCode < 200 || res.statusCode >= 300) {
        res.destroy(); finish(null); return;
      }
      const stream = /text\/event-stream/i.test(res.headers?.['content-type']) ? completionStream(privacy, config) : null;
      if (stream) res.setEncoding('utf8');
      const chunks = [];
      let size = 0;
      res.on('data', chunk => {
        size += Buffer.byteLength(chunk);
        if (size > MAX_RESPONSE_BYTES) { req.destroy(); finish(null); return; }
        if (!stream) chunks.push(chunk);
        else {
          try { stream.push(chunk); } catch { req.destroy(); finish(null); }
        }
      });
      res.on('error', () => finish(null));
      res.on('aborted', () => finish(null));
      res.on('end', () => {
        try {
          if (stream) return finish(stream.finish());
          const parsed = privacy.response(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          const calls = parsed?.choices?.[0]?.message?.tool_calls;
          const content = parsed?.choices?.[0]?.message?.content ?? parsed?.choices?.[0]?.text;
          finish({ content: typeof content === 'string' ? content.trim() : null, usage: parsed?.usage, ...(calls ? { tool_calls: calls } : {}) });
        } catch { finish(null); }
      });
    });
    // This bounds the remote HTTP request, not the wait for a local reply.
    timer = setTimeout(() => { req.destroy(); finish(null); }, timeoutMs);
    req.on('error', () => finish(null));
    req.end(body);
  });
}

module.exports = { completionUrl, requestChatCompletion };
