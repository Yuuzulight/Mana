import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MANA_BIN = path.resolve(__dirname, '../target/mana');
const AETHER_BIN = '/home/antigravity/Yuuzulight/Aether/runelle/target/aether';
const ELYSIA_BIN = '/home/antigravity/Yuuzulight/Elysia/runelle/target/elysia';
const ARCANA_BIN = '/home/antigravity/Yuuzulight/Arcana/runelle/target/arcana';
const FOLIO_BIN = '/home/antigravity/Yuuzulight/Folio/runelle/target/folio';
const SYLPHIRA_BIN = '/home/antigravity/Yuuzulight/Sylphira/runelle/target/sylphira';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mana-eco-e2e-'));
const activeProcs = new Set();

function killAllProcs() {
  for (const p of activeProcs) {
    try { p.kill('SIGTERM'); } catch {}
  }
  for (const p of activeProcs) {
    if (p.exitCode === null && p.signalCode === null) {
      try { p.kill('SIGKILL'); } catch {}
    }
  }
  activeProcs.clear();
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
}
process.on('exit', killAllProcs);
process.on('SIGTERM', () => { killAllProcs(); process.exit(143); });
process.on('SIGINT', () => { killAllProcs(); process.exit(130); });

// --- Synthetic GGUF v3 tiny MoE fixture (matches Aether schema) ---
function makeDetFloats(count, seed = 42) {
  const out = new Float32Array(count);
  let x = seed >>> 0;
  for (let i = 0; i < count; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    out[i] = ((x & 0xffff) / 32768.0 - 1.0) * 0.25;
  }
  return out;
}

class BinWriter {
  constructor() { this.chunks = []; this.len = 0; }
  u32(v) { const b = Buffer.alloc(4); b.writeUInt32LE(v >>> 0, 0); this.chunks.push(b); this.len += 4; }
  u64(v) { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v), 0); this.chunks.push(b); this.len += 8; }
  f32(v) { const b = Buffer.alloc(4); b.writeFloatLE(v, 0); this.chunks.push(b); this.len += 4; }
  str(s) {
    const sb = Buffer.from(s, 'utf8');
    this.u64(sb.length);
    this.chunks.push(sb);
    this.len += sb.length;
  }
  strArray(arr) {
    this.u32(9); this.u32(8); this.u64(arr.length);
    for (const s of arr) this.str(s);
  }
  align(a = 32) {
    const rem = this.len % a;
    if (rem !== 0) {
      const pad = Buffer.alloc(a - rem);
      this.chunks.push(pad);
      this.len += pad.length;
    }
  }
  raw(buf) { this.chunks.push(buf); this.len += buf.length; }
  toBuffer() { return Buffer.concat(this.chunks); }
}

function buildSyntheticGguf(filePath) {
  const dim = 32, nHeads = 2, nKv = 2, ffn = 32, nExp = 2, topK = 2;
  const vocab = ['<pad>', '<bos>', '<eos>', '{', '}', '[', ']', ':', ',', '"', ' ', '0', '1', 'a', 'b', 'h', 'e', 'l', 'o', 'he', 'll', 'hello'];
  const merges = ['h e', 'l l', 'he ll', 'hell o'];
  const w = new BinWriter();
  const tensors = [];
  const dataParts = [];
  let offset = 0;
  function addTensor(name, shapeRowMajor, seed) {
    const ggufDims = [...shapeRowMajor].reverse();
    const numel = shapeRowMajor.reduce((a, b) => a * b, 1);
    const floats = makeDetFloats(numel, seed);
    const bytes = Buffer.from(floats.buffer, floats.byteOffset, floats.byteLength);
    tensors.push({ name, ggufDims, offset });
    dataParts.push(bytes);
    offset += bytes.length;
  }
  addTensor('token_embd.weight', [vocab.length, dim], 11);
  addTensor('output_norm.weight', [dim], 12);
  addTensor('blk.0.attn_norm.weight', [dim], 13);
  addTensor('blk.0.ffn_norm.weight', [dim], 14);
  addTensor('blk.0.attn_q.weight', [dim, dim], 15);
  addTensor('blk.0.attn_k.weight', [dim, dim], 16);
  addTensor('blk.0.attn_v.weight', [dim, dim], 17);
  addTensor('blk.0.attn_output.weight', [dim, dim], 18);
  addTensor('blk.0.ffn_gate_inp.weight', [nExp, dim], 19);
  for (let e = 0; e < nExp; e++) {
    addTensor(`blk.0.ffn_gate.${e}.weight`, [ffn, dim], 20 + e * 3);
    addTensor(`blk.0.ffn_up.${e}.weight`, [ffn, dim], 21 + e * 3);
    addTensor(`blk.0.ffn_down.${e}.weight`, [dim, ffn], 22 + e * 3);
  }
  w.u32(0x46554747); w.u32(3); w.u64(tensors.length); w.u64(15);
  w.str('general.architecture'); w.u32(8); w.str('llama');
  w.str('general.alignment'); w.u32(4); w.u32(32);
  w.str('llama.block_count'); w.u32(4); w.u32(1);
  w.str('llama.embedding_length'); w.u32(4); w.u32(dim);
  w.str('llama.attention.head_count'); w.u32(4); w.u32(nHeads);
  w.str('llama.attention.head_count_kv'); w.u32(4); w.u32(nKv);
  w.str('llama.feed_forward_length'); w.u32(4); w.u32(ffn);
  w.str('llama.context_length'); w.u32(4); w.u32(128);
  w.str('llama.expert_count'); w.u32(4); w.u32(nExp);
  w.str('llama.expert_used_count'); w.u32(4); w.u32(topK);
  w.str('llama.rope.freq_base'); w.u32(6); w.f32(10000.0);
  w.str('tokenizer.ggml.bos_token_id'); w.u32(4); w.u32(1);
  w.str('tokenizer.ggml.eos_token_id'); w.u32(4); w.u32(2);
  w.str('tokenizer.ggml.tokens'); w.strArray(vocab);
  w.str('tokenizer.ggml.merges'); w.strArray(merges);
  for (const t of tensors) {
    w.str(t.name); w.u32(t.ggufDims.length);
    for (const d of t.ggufDims) w.u64(d);
    w.u32(0); w.u64(t.offset);
  }
  w.align(32);
  for (const dp of dataParts) w.raw(dp);
  fs.writeFileSync(filePath, w.toBuffer());
}

// --- Synthetic RGBA PNG sprite fixture (matches Sylphira schema) ---
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const tb = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([tb, data])), 0);
  return Buffer.concat([len, tb, data, crc]);
}
function writeSpritePng(filePath, w = 8, h = 8) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  const raw = Buffer.alloc(h * (1 + w * 4));
  for (let y = 0; y < h; y++) {
    raw[y * (1 + w * 4)] = 0;
    for (let x = 0; x < w; x++) {
      const o = y * (1 + w * 4) + 1 + x * 4;
      raw[o] = 64; raw[o + 1] = 160; raw[o + 2] = 240; raw[o + 3] = 255;
    }
  }
  const idat = zlib.deflateSync(raw);
  fs.writeFileSync(filePath, Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]));
}

function startJsonReadyProc(bin, args, env = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(bin, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...env },
    });
    activeProcs.add(proc);
    let stderr = '';
    let settled = false;
    proc.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
    const rl = readline.createInterface({ input: proc.stdout });
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try { proc.kill('SIGKILL'); } catch {}
        reject(new Error(`Timeout starting ${bin} ${args.join(' ')}; stderr=${stderr}`));
      }
    }, 10000);
    rl.once('line', (line) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        resolve({ proc, info: JSON.parse(line), getStderr: () => stderr });
      } catch (e) {
        reject(new Error(`Invalid ready line from ${bin}: ${line}; stderr=${stderr}`));
      }
    });
    proc.once('exit', (code) => {
      activeProcs.delete(proc);
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`${bin} exited early (${code}); stderr=${stderr}`));
      }
    });
  });
}

async function stopProc(proc) {
  if (!proc) return;
  if (proc.exitCode === null && proc.signalCode === null) {
    const exited = once(proc, 'exit');
    try { proc.kill('SIGTERM'); } catch {}
    await Promise.race([exited, new Promise((r) => setTimeout(r, 2500))]);
    if (proc.exitCode === null && proc.signalCode === null) {
      try { proc.kill('SIGKILL'); } catch {}
    }
  }
  activeProcs.delete(proc);
}

test('6-binary live native Runelle ecosystem integration', async () => {
  const ggufPath = path.join(tmpDir, 'tiny_moe.gguf');
  const spritePath = path.join(tmpDir, 'mana_sprite.png');
  const elysiaDir = path.join(tmpDir, 'elysia_store');
  buildSyntheticGguf(ggufPath);
  writeSpritePng(spritePath, 8, 8);
  fs.mkdirSync(elysiaDir, { recursive: true });

  // Fixture website served locally for Arcana + Folio
  const site = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><head><title>Mana Live Fixture</title></head><body><h1>Hello from Folio</h1><button id="ok">Verify</button></body></html>');
  });
  site.listen(0, '127.0.0.1');
  await once(site, 'listening');
  const siteOrigin = `http://127.0.0.1:${site.address().port}`;
  const arcanaToken = 'mana-eco-token-42';

  let aether = null, arcana = null, mana = null;
  try {
    // Spawn Aether (live local inference)
    aether = await startJsonReadyProc(AETHER_BIN, [
      'serve', '--model', ggufPath, '--model-id', 'mana-tiny-moe',
      '--host', '127.0.0.1', '--port', '0',
      '--vram-budget-mb', '4', '--ram-budget-mb', '8',
    ]);

    // Spawn Arcana backed by live Folio broker
    arcana = await startJsonReadyProc(ARCANA_BIN, [
      'api', '--backend=folio', `--folio-broker=${FOLIO_BIN}`,
      '--port=0', `--token=${arcanaToken}`,
      '--allow-private-network', `--folio-allow-origin=${siteOrigin}`,
    ]);

    const ecoEnv = {
      MANA_HOST: '127.0.0.1',
      MANA_PORT: '0',
      MANA_ALLOW_REMOTE_AI: '0',
      MANA_TOOL_APPROVAL: 'smart',
      MANA_ELYSIA_DIR: elysiaDir,
      MANA_ELYSIA_DEVICE: '1',
      MANA_ARCANA_ALLOWED_ORIGINS: siteOrigin,
      MANA_AETHER_BIN: AETHER_BIN,
      MANA_ELYSIA_BIN: ELYSIA_BIN,
      MANA_ARCANA_BIN: ARCANA_BIN,
      MANA_FOLIO_BIN: FOLIO_BIN,
      MANA_SYLPHIRA_BIN: SYLPHIRA_BIN,
      MANA_AETHER_URL: `http://127.0.0.1:${aether.info.port}`,
      MANA_AETHER_MODEL_ID: 'mana-tiny-moe',
      MANA_ARCANA_URL: arcana.info.endpoint,
      MANA_ARCANA_TOKEN: arcanaToken,
      MANA_SYLPHIRA_MODEL: spritePath,
      MANA_MCP_SERVER_ENABLED: '1',
    };

    // 1. Verify `mana doctor --json` passes all 5 ecosystem binaries + local-AI policy
    const docRaw = execFileSync(MANA_BIN, ['doctor', '--json'], { encoding: 'utf8', env: { ...process.env, ...ecoEnv }, timeout: 15000 });
    const doc = JSON.parse(docRaw);
    assert.equal(doc.ok, true, `doctor failed: ${docRaw}`);
    assert.equal(doc.summary.fail, 0);
    for (const id of ['local-ai-policy', 'loopback-bind', 'bin-aether', 'bin-elysia', 'bin-arcana', 'bin-folio', 'bin-sylphira']) {
      const ch = doc.checks.find((c) => c.id === id);
      assert.ok(ch, `missing doctor check ${id}`);
      assert.equal(ch.status, 'pass', `expected ${id} pass, got ${ch.status}: ${ch.message}`);
    }

    // 7. Non-loopback bind without MANA_ADMIN_SECRET must exit non-zero (fail-closed)
    const badBindEnv = { ...process.env, ...ecoEnv };
    delete badBindEnv.MANA_ADMIN_SECRET;
    const badBind = spawnSync(MANA_BIN, ['serve', '--host', '0.0.0.0', '--port', '0'], {
      encoding: 'utf8',
      env: badBindEnv,
      timeout: 5000,
    });
    assert.notEqual(badBind.status, 0, 'non-loopback bind without MANA_ADMIN_SECRET must fail');
    assert.match(badBind.stderr, /non-loopback/i);

    // Spawn live Mana server
    mana = await startJsonReadyProc(MANA_BIN, ['serve', '--host', '127.0.0.1', '--port', '0'], ecoEnv);
    const manaBase = `http://127.0.0.1:${mana.info.port}`;

    // Health check
    const healthResp = await fetch(`${manaBase}/health`);
    assert.equal(healthResp.status, 200);
    const health = await healthResp.json();
    assert.equal(health.ok, true);
    assert.equal(health.name, 'mana');

    // 2a. POST /reply -> Aether + Elysia + Sylphira
    const replyResp = await fetch(`${manaBase}/reply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'sess-synergy-1',
        text: 'quantum photon bridge hello',
        maxTokens: 6,
      }),
    });
    assert.equal(replyResp.status, 200);
    const replyJson = await replyResp.json();
    assert.equal(replyJson.sessionId, 'sess-synergy-1');
    assert.equal(replyJson.avatarUpdated, true, 'expected live Sylphira update');
    assert.ok(replyJson.avatarFrameBytes > 0, `expected BGRA frame bytes > 0, got ${replyJson.avatarFrameBytes}`);
    assert.match(replyJson.avatarFrameHash, /^[0-9a-f]{64}$/);
    assert.ok(Number(replyJson.userElysiaKey) >= 1000001);
    assert.ok(Number(replyJson.assistantElysiaKey) >= 1000002);

    // Verify /avatar/frame reports live BGRA metadata + hash
    const frameResp = await (await fetch(`${manaBase}/avatar/frame`)).json();
    assert.equal(frameResp.ok, true);
    assert.equal(frameResp.format, 'bgra8-premul');
    assert.ok(frameResp.bytes > 0);
    assert.equal(frameResp.hash, replyJson.avatarFrameHash);

    // 2b. POST /reply/stream (SSE) -> live Aether streaming + Elysia + Sylphira
    const sseResp = await fetch(`${manaBase}/reply/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'sess-synergy-1',
        text: 'stream test hello',
        maxTokens: 4,
      }),
    });
    assert.equal(sseResp.status, 200);
    assert.match(sseResp.headers.get('content-type') || '', /text\/event-stream/);
    const sseText = await sseResp.text();
    assert.match(sseText, /data: \{"type":"final"/);
    assert.match(sseText, /data: \[DONE\]/);

    // Verify Elysia directly via `elysia scan`
    const scanOut = execFileSync(ELYSIA_BIN, [elysiaDir, '1', 'scan'], { encoding: 'utf8', timeout: 5000 }).trim();
    assert.ok(scanOut.includes(replyJson.userElysiaKey), `elysia scan missing user key ${replyJson.userElysiaKey}: ${scanOut}`);
    assert.ok(scanOut.includes(replyJson.assistantElysiaKey), `elysia scan missing assistant key ${replyJson.assistantElysiaKey}: ${scanOut}`);

    // 3. GET /sessions?q=... finds persisted conversation turn
    const sHit = await (await fetch(`${manaBase}/sessions?q=photon`)).json();
    assert.equal(sHit.query, 'photon');
    assert.equal(sHit.sessions.length, 1);
    assert.equal(sHit.sessions[0].sessionId, 'sess-synergy-1');
    const sMiss = await (await fetch(`${manaBase}/sessions?q=nonexistent_xyz_999`)).json();
    assert.equal(sMiss.sessions.length, 0);
    const turns = await (await fetch(`${manaBase}/sessions/sess-synergy-1/turns`)).json();
    assert.equal(turns.total, 4);

    // 4. Browser automation end-to-end through live Arcana + Folio
    const navResp = await fetch(`${manaBase}/browser-automation/navigate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: `${siteOrigin}/` }),
    });
    assert.equal(navResp.status, 200);
    const nav = await navResp.json();
    assert.equal(nav.ok, true);
    assert.ok(nav.pageId);

    const snapResp = await fetch(`${manaBase}/browser-automation/snapshot`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pageId: nav.pageId }),
    });
    assert.equal(snapResp.status, 200);
    const snap = await snapResp.json();
    assert.equal(snap.ok, true);
    assert.match(JSON.stringify(snap.snapshot), /Hello from Folio/);

    const act = await (await fetch(`${manaBase}/browser-automation/activity`)).json();
    assert.ok(act.activity.length >= 2);

    // 5. Destructive tool request blocked even in auto mode, logged in Guardian audit, then approved
    const setAuto = await fetch(`${manaBase}/approvals/tool-mode`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'auto' }),
    });
    assert.equal(setAuto.status, 200);

    const reqDest = await fetch(`${manaBase}/approvals/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tool: 'delete_database', args: { db: 'prod' } }),
    });
    assert.equal(reqDest.status, 202);
    const destJson = await reqDest.json();
    assert.equal(destJson.status, 'pending');
    assert.equal(destJson.risk, 'destructive');

    const pend = await (await fetch(`${manaBase}/approvals/pending`)).json();
    assert.equal(pend.pending.length, 1);
    assert.equal(pend.pending[0].id, destJson.id);

    const aud1 = await (await fetch(`${manaBase}/approvals/guardian-audit`)).json();
    assert.ok(aud1.entries.some((e) => e.id === destJson.id && e.decision === 'blocked-pending'));

    const decResp = await fetch(`${manaBase}/approvals/${destJson.id}/decide`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'allow-once' }),
    });
    assert.equal(decResp.status, 200);
    const decJson = await decResp.json();
    assert.equal(decJson.approved, true);
    assert.equal((await (await fetch(`${manaBase}/approvals/pending`)).json()).pending.length, 0);

    // 6. Native `mana mcp` JSON-RPC 2.0 stdio test
    const mcpChild = spawn(MANA_BIN, ['mcp'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...ecoEnv },
    });
    activeProcs.add(mcpChild);
    let mcpOut = '';
    mcpChild.stdout.on('data', (c) => { mcpOut += c.toString('utf8'); });
    const reqs = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'mana_doctor', arguments: {} } },
    ];
    for (const r of reqs) mcpChild.stdin.write(JSON.stringify(r) + '\n');
    mcpChild.stdin.end();
    const [mcpCode] = await once(mcpChild, 'exit');
    activeProcs.delete(mcpChild);
    assert.equal(mcpCode, 0);
    const lines = mcpOut.trim().split('\n').filter(Boolean);
    assert.equal(lines.length, 3, `expected exactly 3 JSON-RPC responses (no notification output), got ${lines.length}: ${mcpOut}`);
    const mInit = JSON.parse(lines[0]);
    const mList = JSON.parse(lines[1]);
    const mCall = JSON.parse(lines[2]);
    assert.equal(mInit.result.serverInfo.name, 'mana');
    assert.ok(mList.result.tools.some((t) => t.name === 'mana_doctor'));
    assert.ok(mList.result.tools.some((t) => t.name === 'mana_memory_search'));
    assert.ok(mList.result.tools.some((t) => t.name === 'mana_browser_snapshot'));
    assert.ok(mList.result.tools.some((t) => t.name === 'mana_aether_status'));
    assert.ok(mList.result.tools.some((t) => t.name === 'mana_avatar_state'));
    const callDoc = JSON.parse(mCall.result.content[0].text);
    assert.equal(callDoc.ok, true);
  } finally {
    await stopProc(mana?.proc);
    await stopProc(arcana?.proc);
    await stopProc(aether?.proc);
    await new Promise((r) => site.close(r));
  }
});
