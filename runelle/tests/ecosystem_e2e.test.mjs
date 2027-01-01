import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import vm from 'node:vm';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MANA_BIN = path.resolve(__dirname, '../target/mana');
const REPOS_ROOT = path.resolve(__dirname, '../../..');
const AETHER_BIN = process.env.MANA_AETHER_BIN || path.join(REPOS_ROOT, 'Aether/runelle/target/aether');
const ELYSIA_BIN = process.env.MANA_ELYSIA_BIN || path.join(REPOS_ROOT, 'Elysia/runelle/target/elysia');
const ARCANA_BIN = process.env.MANA_ARCANA_BIN || path.join(REPOS_ROOT, 'Arcana/runelle/target/arcana');
const FOLIO_BIN = process.env.MANA_FOLIO_BIN || path.join(REPOS_ROOT, 'Folio/runelle/target/folio');
const SYLPHIRA_BIN = process.env.MANA_SYLPHIRA_BIN || path.join(REPOS_ROOT, 'Sylphira/runelle/target/sylphira');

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
  try {
    for (const f of fs.readdirSync('/dev/shm')) {
      if (f.startsWith('mana_syl_')) {
        try { fs.unlinkSync(path.join('/dev/shm', f)); } catch {}
      }
    }
  } catch {}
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
  str(s) { const sb = Buffer.from(s, 'utf8'); this.u64(sb.length); this.chunks.push(sb); this.len += sb.length; }
  strArray(arr) { this.u32(9); this.u32(8); this.u64(arr.length); for (const s of arr) this.str(s); }
  align(a = 32) { const rem = this.len % a; if (rem !== 0) { const p = Buffer.alloc(a - rem); this.chunks.push(p); this.len += p.length; } }
  raw(b) { this.chunks.push(b); this.len += b.length; }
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
      } catch {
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

test('6-binary full-parity live native Runelle ecosystem integration', async () => {
  const ggufPath = path.join(tmpDir, 'tiny_moe.gguf');
  const spritePath = path.join(tmpDir, 'mana_sprite.png');
  const elysiaDir = path.join(tmpDir, 'elysia_store');
  const wsDir = path.join(tmpDir, 'editor_ws');
  const vaultDir = path.join(tmpDir, 'obsidian_vault');
  const legacyDir = path.join(tmpDir, 'legacy_json');
  const migElysiaDir = path.join(tmpDir, 'migrated_elysia');
  const badLegacyDir = path.join(tmpDir, 'corrupt_legacy');
  const badElysiaDir = path.join(tmpDir, 'corrupt_elysia');
  const adminSecret = 'super-top-secret-mana-token-9988';

  buildSyntheticGguf(ggufPath);
  writeSpritePng(spritePath, 8, 8);
  for (const d of [elysiaDir, wsDir, vaultDir, legacyDir, migElysiaDir, badLegacyDir, badElysiaDir]) {
    fs.mkdirSync(d, { recursive: true });
  }
  fs.writeFileSync(path.join(wsDir, 'hello.txt'), 'original workspace content\n', 'utf8');
  fs.writeFileSync(path.join(legacyDir, 'sessions.json'), JSON.stringify({
    sessions: [{ sessionId: 'legacy-s1', turns: [{ role: 'user', content: 'remember quantum coffee' }, { role: 'assistant', content: 'logged' }] }],
  }), 'utf8');
  fs.writeFileSync(path.join(legacyDir, 'facts.json'), JSON.stringify({
    facts: [{ key: 'favorite_drink', value: 'matcha latte' }, { key: 'theme', value: 'dark' }],
  }), 'utf8');
  fs.writeFileSync(path.join(legacyDir, 'summaries.json'), JSON.stringify({
    summaries: [{ sessionId: 'legacy-s1', summary: 'Discussed quantum coffee preferences.' }],
  }), 'utf8');
  fs.writeFileSync(path.join(badLegacyDir, 'broken.json'), '{not valid json', 'utf8');

  // Multi-resource fixture website for Arcana + Folio (HTML + CSS + JS)
  const site = http.createServer((req, res) => {
    if (req.url === '/app.css') {
      res.writeHead(200, { 'Content-Type': 'text/css' });
      res.end(':root{--c:#4f8cff}body{color:var(--c)}');
      return;
    }
    if (req.url === '/app.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript' });
      res.end('const el=document.getElementById("msg");if(el)el.textContent="Folio JS OK";');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><head><title>Mana Live Fixture</title><link rel="stylesheet" href="/app.css"></head><body><h1>Hello from Folio</h1><p id="msg">pending</p><button id="ok">Verify</button><script src="/app.js"></script></body></html>');
  });
  site.listen(0, '127.0.0.1');
  await once(site, 'listening');
  const siteOrigin = `http://127.0.0.1:${site.address().port}`;
  const arcanaToken = 'mana-eco-token-42';

  let aether = null, arcana = null, mana = null, manaUi = null;
  try {
    aether = await startJsonReadyProc(AETHER_BIN, [
      'serve', '--model', ggufPath, '--model-id', 'mana-tiny-moe',
      '--host', '127.0.0.1', '--port', '0',
      '--vram-budget-mb', '4', '--ram-budget-mb', '8',
    ]);
    arcana = await startJsonReadyProc(ARCANA_BIN, [
      'api', '--backend=folio', `--folio-broker=${FOLIO_BIN}`,
      '--port=0', `--token=${arcanaToken}`,
      '--allow-private-network', `--folio-allow-origin=${siteOrigin}`,
    ]);

    const ecoEnv = {
      MANA_HOST: '127.0.0.1',
      MANA_PORT: '0',
      MANA_ALLOW_REMOTE_AI: '0',
      MANA_ADMIN_SECRET: adminSecret,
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
      MANA_SYLPHIRA_SHM: '1',
      MANA_OBSIDIAN_VAULT_DIR: vaultDir,
      MANA_EDITOR_WORKSPACE_DIR: wsDir,
      MANA_MCP_SERVER_ENABLED: '1',
    };
    const adminHdrs = { 'Content-Type': 'application/json', 'X-Mana-Admin-Secret': adminSecret };

    // 1. Doctor check
    const docRaw = execFileSync(MANA_BIN, ['doctor', '--json'], { encoding: 'utf8', env: { ...process.env, ...ecoEnv }, timeout: 15000 });
    const doc = JSON.parse(docRaw);
    assert.equal(doc.ok, true, `doctor failed: ${docRaw}`);
    assert.equal(doc.summary.fail, 0);
    for (const id of ['local-ai-policy', 'loopback-bind', 'bin-aether', 'bin-elysia', 'bin-arcana', 'bin-folio', 'bin-sylphira', 'voice-tts']) {
      const ch = doc.checks.find((c) => c.id === id);
      assert.ok(ch && ch.status === 'pass', `expected ${id} pass: ${JSON.stringify(ch)}`);
    }

    // 2. Fail-closed non-loopback bind without MANA_ADMIN_SECRET
    const badBindEnv = { ...process.env, ...ecoEnv };
    delete badBindEnv.MANA_ADMIN_SECRET;
    const badBind = spawnSync(MANA_BIN, ['serve', '--host', '0.0.0.0', '--port', '0'], { encoding: 'utf8', env: badBindEnv, timeout: 5000 });
    assert.notEqual(badBind.status, 0);
    assert.match(badBind.stderr, /non-loopback/i);

    // 3. `mana migrate-memory` on synthetic legacy JSON + corrupt JSON fail-closed test
    const migRaw = execFileSync(MANA_BIN, ['migrate-memory', legacyDir, migElysiaDir, '1'], { encoding: 'utf8', env: { ...process.env, ...ecoEnv }, timeout: 15000 });
    const mig = JSON.parse(migRaw.trim());
    assert.equal(mig.ok, true);
    assert.equal(mig.deviceId, 1);
    assert.equal(mig.recordCount, 4);
    assert.equal(mig.verifiedCount, 4);
    assert.match(mig.backupSha256, /^[0-9a-f]{64}$/);
    const markerPath = path.join(migElysiaDir, '.elysia-primary-v1.json');
    assert.ok(fs.existsSync(markerPath), 'marker file written');
    const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    assert.equal(marker.backupSha256, mig.backupSha256);
    const migScan = execFileSync(ELYSIA_BIN, [migElysiaDir, '1', 'scan'], { encoding: 'utf8', timeout: 5000 });
    for (const k of mig.keys) {
      assert.ok(migScan.includes(`${k} `), `elysia scan missing migrated key ${k}: ${migScan}`);
    }
    const badMig = spawnSync(MANA_BIN, ['migrate-memory', badLegacyDir, badElysiaDir, '1'], { encoding: 'utf8', env: { ...process.env, ...ecoEnv }, timeout: 10000 });
    assert.notEqual(badMig.status, 0, 'corrupt legacy JSON must fail closed');
    assert.equal(fs.existsSync(path.join(badElysiaDir, '.elysia-primary-v1.json')), false, 'marker must not be written on failure');

    // 4. `mana ui --port=0` CLI test
    manaUi = await startJsonReadyProc(MANA_BIN, ['ui', '--host', '127.0.0.1', '--port=0'], ecoEnv);
    assert.match(manaUi.info.uiUrl, /^http:\/\/127\.0\.0\.1:\d+\/$/);
    const uiResp = await fetch(manaUi.info.uiUrl);
    assert.equal(uiResp.status, 200);
    await stopProc(manaUi.proc);
    manaUi = null;

    // 5. Spawn live Mana server
    mana = await startJsonReadyProc(MANA_BIN, ['serve', '--host', '127.0.0.1', '--port', '0'], ecoEnv);
    const manaBase = `http://127.0.0.1:${mana.info.port}`;

    // 5a. GET / Web UI security + JS syntax verification via vm.Script
    const webResp = await fetch(`${manaBase}/`);
    assert.equal(webResp.status, 200);
    assert.match(webResp.headers.get('content-type') || '', /text\/html; charset=utf-8/);
    assert.equal(webResp.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(webResp.headers.get('referrer-policy'), 'no-referrer');
    assert.match(webResp.headers.get('content-security-policy') || '', /default-src 'self'/);
    const html = await webResp.text();
    assert.equal(html.includes(adminSecret), false, 'Web UI MUST NEVER leak MANA_ADMIN_SECRET');
    assert.equal(html.includes('innerHTML'), false, 'Web UI must not use innerHTML');
    const sOpen = html.indexOf('<script>');
    const sClose = sOpen >= 0 ? html.indexOf('</script>', sOpen + 8) : -1;
    assert.ok(sOpen >= 0 && sClose > sOpen, 'Web UI inline script present');
    new vm.Script(html.slice(sOpen + 8, sClose), { filename: 'mana-webui.js' });

    // 5b. Aether /models/status exposes /props & /lora-adapters
    const mStat = await (await fetch(`${manaBase}/models/status`)).json();
    assert.equal(mStat.ok, true);
    assert.ok(mStat.props, 'Aether /props included');
    assert.ok(mStat.loraAdapters !== undefined, 'Aether /lora-adapters included');

    // 5c. POST /reply -> Aether + Elysia + Sylphira (with zero-copy shm_ring!)
    const replyJson = await (await fetch(`${manaBase}/reply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 'sess-synergy-1', text: 'quantum photon bridge hello', maxTokens: 6 }),
    })).json();
    assert.equal(replyJson.avatarUpdated, true);
    assert.equal(replyJson.shmActive, true, 'expected zero-copy shm_ring active with Sylphira');
    assert.ok(replyJson.avatarFrameBytes > 0);
    assert.match(replyJson.avatarFrameHash, /^[0-9a-f]{64}$/);

    // /avatar/frame?includePixels=1 exposes base64 BGRA frame for Web UI canvas
    const frameJson = await (await fetch(`${manaBase}/avatar/frame?includePixels=1`)).json();
    assert.equal(frameJson.ok, true);
    assert.equal(frameJson.shmActive, true);
    assert.ok(frameJson.bgraBase64 && Buffer.from(frameJson.bgraBase64, 'base64').length === frameJson.bytes);

    // 5d. POST /tts/speak -> WAV -> DSP LipSync -> live Sylphira + /transcribe fail-closed 503
    const ttsJson = await (await fetch(`${manaBase}/tts/speak`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Hello from native Mana voice synthesis!', provider: 'synth' }),
    })).json();
    assert.equal(ttsJson.ok, true);
    assert.equal(ttsJson.provider, 'synth');
    const wavBuf = Buffer.from(ttsJson.wavBase64, 'base64');
    assert.equal(wavBuf.subarray(0, 4).toString('ascii'), 'RIFF');
    assert.equal(wavBuf.subarray(8, 12).toString('ascii'), 'WAVE');
    assert.ok(ttsJson.open > 0, `expected DSP LipSync open > 0, got ${ttsJson.open}`);
    assert.ok(ttsJson.form > 0, `expected DSP LipSync form > 0, got ${ttsJson.form}`);
    assert.equal(ttsJson.avatarUpdated, true);
    assert.ok(ttsJson.avatarFrameBytes > 0);

    const ttsWavResp = await fetch(`${manaBase}/tts/speak?format=wav`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'audio check' }),
    });
    assert.equal(ttsWavResp.status, 200);
    assert.equal(ttsWavResp.headers.get('content-type'), 'audio/wav');
    const rawWav = Buffer.from(await ttsWavResp.arrayBuffer());
    assert.equal(rawWav.subarray(0, 4).toString('ascii'), 'RIFF');

    const sttResp = await fetch(`${manaBase}/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ audioBase64: ttsJson.wavBase64 }),
    });
    assert.equal(sttResp.status, 503);
    const sttJson = await sttResp.json();
    assert.equal(sttJson.remoteFallback, false);

    // 5e. POST /reply/stream SSE
    const sseResp = await fetch(`${manaBase}/reply/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 'sess-synergy-1', text: 'stream test hello', maxTokens: 4 }),
    });
    assert.equal(sseResp.status, 200);
    assert.match(sseResp.headers.get('content-type') || '', /text\/event-stream/);
    const sseText = await sseResp.text();
    assert.match(sseText, /data: \{"type":"final"/);
    assert.match(sseText, /data: \[DONE\]/);

    // Direct Elysia scan check
    const scanOut = execFileSync(ELYSIA_BIN, [elysiaDir, '1', 'scan'], { encoding: 'utf8', timeout: 5000 });
    assert.ok(scanOut.includes(replyJson.userElysiaKey));
    assert.ok(scanOut.includes(replyJson.assistantElysiaKey));

    // 5f. Document ingest -> BM25 rebuild -> ranked /api/memory/search + ranked /sessions?q=
    const ing1 = await (await fetch(`${manaBase}/documents/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'weak-doc', title: 'Random', format: 'md', content: 'General notes mentioning nebula once among lots of ordinary unrelated words.' }),
    })).json();
    assert.equal(ing1.ok, true);
    const ing2 = await (await fetch(`${manaBase}/documents/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'strong-doc', title: 'Nebula Guide', format: 'md', content: '# Nebula\nNebula resonance nebula spectrum nebula interferometer' }),
    })).json();
    assert.equal(ing2.ok, true);
    const rebResp = await fetch(`${manaBase}/admin/retriever/rebuild`, { method: 'POST', headers: adminHdrs });
    assert.equal(rebResp.status, 200);
    const sRes = await (await fetch(`${manaBase}/api/memory/search?q=nebula+resonance`)).json();
    assert.ok(sRes.results.length >= 2);
    assert.equal(sRes.results[0].sourceId, 'strong-doc', 'BM25 must rank strong-doc first');
    const sessRanked = await (await fetch(`${manaBase}/sessions?q=photon`)).json();
    assert.equal(sessRanked.ranking, 'bm25+tfidf-hybrid');
    assert.equal(sessRanked.sessions[0].sessionId, 'sess-synergy-1');

    // 5g. Arcana /panel reachable + Folio multi-resource navigate/snapshot
    const arcanaBase = arcana.info.endpoint.replace(/\/+$/, '');
    const panelResp = await fetch(`${arcanaBase}/panel`);
    assert.equal(panelResp.status, 200);
    assert.match(panelResp.headers.get('content-type') || '', /text\/html/);
    const nav = await (await fetch(`${manaBase}/browser-automation/navigate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: `${siteOrigin}/` }),
    })).json();
    assert.equal(nav.ok, true);
    const snap = await (await fetch(`${manaBase}/browser-automation/snapshot`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pageId: nav.pageId }),
    })).json();
    assert.equal(snap.ok, true);
    assert.match(JSON.stringify(snap.snapshot), /Hello from Folio/);

    // 5h. Editor Workspace: traversal 403, proposal -> approve -> verify -> restore snapshot (+ 409 stale)
    assert.equal((await fetch(`${manaBase}/editors/workspace/file?path=../etc/passwd`, { headers: adminHdrs })).status, 403);
    assert.equal((await fetch(`${manaBase}/editors/workspace/file?path=hello.txt`)).status, 401, 'admin secret enforced on editor routes');
    const prop = await (await fetch(`${manaBase}/editors/workspace/proposals`, {
      method: 'POST',
      headers: adminHdrs,
      body: JSON.stringify({ path: 'hello.txt', proposedContent: 'updated by proposal\n', summary: 'e2e test edit' }),
    })).json();
    assert.ok(prop.proposal && prop.proposal.id);
    const apprProp = await (await fetch(`${manaBase}/editors/workspace/proposals/${prop.proposal.id}/approve`, {
      method: 'POST', headers: adminHdrs,
    })).json();
    assert.equal(apprProp.proposal.status, 'approved');
    assert.equal(fs.readFileSync(path.join(wsDir, 'hello.txt'), 'utf8'), 'updated by proposal\n');
    const snapId = apprProp.snapshot.id;
    const restOk = await fetch(`${manaBase}/editors/workspace/snapshots/${snapId}/restore`, {
      method: 'POST', headers: adminHdrs, body: JSON.stringify({}),
    });
    assert.equal(restOk.status, 200);
    assert.equal(fs.readFileSync(path.join(wsDir, 'hello.txt'), 'utf8'), 'original workspace content\n');
    // Calling restore again when file no longer matches afterSha256 must return 409 Conflict!
    const restStale = await fetch(`${manaBase}/editors/workspace/snapshots/${snapId}/restore`, {
      method: 'POST', headers: adminHdrs, body: JSON.stringify({}),
    });
    assert.equal(restStale.status, 409);

    // 5i. Self-work blocked pending approval even in auto mode; Obsidian traversal & approval gate
    assert.equal((await fetch(`${manaBase}/approvals/tool-mode`, { method: 'POST', headers: adminHdrs, body: JSON.stringify({ mode: 'auto' }) })).status, 200);
    const swResp = await fetch(`${manaBase}/self-work/start`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ goal: 'self improve' }),
    });
    assert.equal(swResp.status, 202);
    const swJson = await swResp.json();
    assert.equal(swJson.status, 'pending_approval');
    assert.equal(swJson.filesModified, false);

    assert.equal((await fetch(`${manaBase}/obsidian/notes?path=../secret.md`)).status, 403);
    assert.equal((await fetch(`${manaBase}/approvals/tool-mode`, { method: 'POST', headers: adminHdrs, body: JSON.stringify({ mode: 'smart' }) })).status, 200);
    const obsPend = await fetch(`${manaBase}/obsidian/notes`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: 'daily.md', content: '# Hi' }),
    });
    assert.equal(obsPend.status, 202);
    const obsPendJ = await obsPend.json();
    await fetch(`${manaBase}/approvals/${obsPendJ.id}/decide`, {
      method: 'POST', headers: adminHdrs, body: JSON.stringify({ decision: 'allow-once' }),
    });
    const obsOk = await fetch(`${manaBase}/obsidian/notes`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: 'daily.md', content: '# Hi', approveId: obsPendJ.id }),
    });
    assert.equal(obsOk.status, 200);
    assert.equal(fs.readFileSync(path.join(vaultDir, 'daily.md'), 'utf8'), '# Hi');

    // 5j. Desktop control allowlist & Cron persistence
    const dcAllow = await (await fetch(`${manaBase}/desktop-control/allow-app`, {
      method: 'POST', headers: adminHdrs, body: JSON.stringify({ app: 'editor' }),
    })).json();
    assert.ok(dcAllow.allowlist.includes('editor'));
    const dcAct = await fetch(`${manaBase}/desktop-control/action`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'click', app: 'other_app' }),
    });
    assert.equal(dcAct.status, 403);

    const cronAdd = await (await fetch(`${manaBase}/cron`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'morning', schedule: '0 9 * * *', prompt: 'Summarize' }),
    })).json();
    assert.equal(cronAdd.ok, true);
    const cronDisk = JSON.parse(fs.readFileSync(path.join(elysiaDir, 'mana_cron.json'), 'utf8'));
    assert.ok(cronDisk.jobs.some((j) => j.name === 'morning'));

    // 5k. Native `mana mcp` JSON-RPC 2.0 stdio test
    const mcpChild = spawn(MANA_BIN, ['mcp'], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...ecoEnv } });
    activeProcs.add(mcpChild);
    let mcpOut = '';
    mcpChild.stdout.on('data', (c) => { mcpOut += c.toString('utf8'); });
    for (const r of [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'mana_doctor', arguments: {} } },
    ]) mcpChild.stdin.write(JSON.stringify(r) + '\n');
    mcpChild.stdin.end();
    const [mcpCode] = await once(mcpChild, 'exit');
    activeProcs.delete(mcpChild);
    assert.equal(mcpCode, 0);
    const lines = mcpOut.trim().split('\n').filter(Boolean);
    assert.equal(lines.length, 3);
    assert.equal(JSON.parse(lines[0]).result.serverInfo.name, 'mana');
    assert.equal(JSON.parse(JSON.parse(lines[2]).result.content[0].text).ok, true);

    // 5l. Live Discord / Telegram / Matrix HTTP bridge executors + loopback guard + [REDACTED] events
    const bridgeHits = { discord: [], telegram: [], matrix: [] };
    const makeBridgeMock = (name) => http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c.toString('utf8'); });
      req.on('end', () => {
        bridgeHits[name].push({ method: req.method, url: req.url, auth: req.headers.authorization || '', body: JSON.parse(body || '{}') });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, bridge: name, echoed: req.headers.authorization || '' }));
      });
    });
    const mockDiscord = makeBridgeMock('discord');
    const mockTelegram = makeBridgeMock('telegram');
    const mockMatrix = makeBridgeMock('matrix');
    const bridgeServers = [mockDiscord, mockTelegram, mockMatrix];
    try {
      for (const s of bridgeServers) {
        s.listen(0, '127.0.0.1');
        await once(s, 'listening');
      }
      const discordTok = 'DISC_SECRET_TOK_8811';
      const telegramTok = 'TG_SECRET_TOK_7722';
      const matrixTok = 'MX_SECRET_TOK_6633';
      const discordPathSec = 'DISC_WEBHOOK_PATH_SECRET';
      const telegramPathSec = 'TG_BOT_PATH_SECRET';
      const matrixPathSec = 'MX_ROOM_PATH_SECRET';
      const discordUrl = `http://127.0.0.1:${mockDiscord.address().port}/api/webhooks/123/${discordPathSec}`;
      const telegramUrl = `http://127.0.0.1:${mockTelegram.address().port}/bot${telegramPathSec}/sendMessage`;
      const matrixUrl = `http://127.0.0.1:${mockMatrix.address().port}/_matrix/client/v3/rooms/${matrixPathSec}/send/m.room.message`;

      const sendDiscord = await fetch(`${manaBase}/bridges/send`, {
        method: 'POST', headers: adminHdrs,
        body: JSON.stringify({ provider: 'discord', text: 'hello discord live', roomId: 'chan-1', webhookUrl: discordUrl, token: discordTok }),
      });
      assert.equal(sendDiscord.status, 200);
      const sdJson = await sendDiscord.json();
      assert.equal(sdJson.ok, true);
      assert.equal(sdJson.upstreamStatus, 200);
      assert.equal(sdJson.token, '[REDACTED]');
      assert.equal(sdJson.authorization, '[REDACTED]');
      assert.equal(JSON.stringify(sdJson).includes(discordTok), false);
      assert.equal(JSON.stringify(sdJson).includes(discordPathSec), false);
      assert.equal(bridgeHits.discord.length, 1);
      assert.equal(bridgeHits.discord[0].body.content, 'hello discord live');
      assert.equal(bridgeHits.discord[0].body.channel_id, 'chan-1');
      assert.equal(bridgeHits.discord[0].auth, `Bearer ${discordTok}`);

      const sendTelegram = await fetch(`${manaBase}/bridges/send`, {
        method: 'POST', headers: adminHdrs,
        body: JSON.stringify({ provider: 'telegram', text: 'hello telegram live', roomId: '42001', webhookUrl: telegramUrl, token: telegramTok }),
      });
      assert.equal(sendTelegram.status, 200);
      const stJson = await sendTelegram.json();
      assert.equal(stJson.ok, true);
      assert.equal(JSON.stringify(stJson).includes(telegramTok), false);
      assert.equal(JSON.stringify(stJson).includes(telegramPathSec), false);
      assert.equal(bridgeHits.telegram.length, 1);
      assert.equal(bridgeHits.telegram[0].body.chat_id, '42001');
      assert.equal(bridgeHits.telegram[0].body.text, 'hello telegram live');
      assert.equal(bridgeHits.telegram[0].auth, `Bearer ${telegramTok}`);

      const sendMatrix = await fetch(`${manaBase}/bridges/send`, {
        method: 'POST', headers: adminHdrs,
        body: JSON.stringify({ provider: 'matrix', text: 'hello matrix live', roomId: '!abc:local', webhookUrl: matrixUrl, token: matrixTok }),
      });
      assert.equal(sendMatrix.status, 200);
      const smJson = await sendMatrix.json();
      assert.equal(smJson.ok, true);
      assert.equal(JSON.stringify(smJson).includes(matrixTok), false);
      assert.equal(JSON.stringify(smJson).includes(matrixPathSec), false);
      assert.equal(bridgeHits.matrix.length, 1);
      assert.equal(bridgeHits.matrix[0].body.msgtype, 'm.text');
      assert.equal(bridgeHits.matrix[0].body.body, 'hello matrix live');
      assert.equal(bridgeHits.matrix[0].body.room_id, '!abc:local');
      assert.equal(bridgeHits.matrix[0].auth, `Bearer ${matrixTok}`);

      // Disallowed non-loopback & spoofing targets MUST fail closed with 403
      for (const badUrl of [
        'https://discord.com/api/webhooks/1/REMOTE_BLOCK_SEC',
        'http://example.com/hook/REMOTE_EX_SEC',
        'http://127.evil.com/hook/REMOTE_127_SEC',
        'http://127.0.0.1@example.com/hook/REMOTE_AT_SEC',
      ]) {
        const blk = await fetch(`${manaBase}/bridges/send`, {
          method: 'POST', headers: adminHdrs,
          body: JSON.stringify({ provider: 'discord', text: 'must block', webhookUrl: badUrl, token: 'BLOCKED_TOK_99' }),
        });
        assert.equal(blk.status, 403, `expected 403 for ${badUrl}`);
        const blkText = await blk.text();
        assert.equal(blkText.includes('BLOCKED_TOK_99'), false);
        assert.equal(blkText.includes('REMOTE_'), false);
      }

      // Incoming webhook validation + secret redaction
      assert.equal((await fetch(`${manaBase}/bridges/webhook/invalidprov`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: 'x' }),
      })).status, 400);
      assert.equal((await fetch(`${manaBase}/bridges/webhook/discord`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{malformed-json',
      })).status, 400);

      const whHdrSecret = 'INBOUND_HDR_SECRET_5544';
      const whBodySecret = 'INBOUND_BODY_SECRET_3322';
      const whResp = await fetch(`${manaBase}/bridges/webhook/telegram`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': whHdrSecret },
        body: JSON.stringify({ update_id: 99, message: { text: 'hi from webhook', secret: whBodySecret, nested: { api_key: 'NESTED_API_KEY_1100' } } }),
      });
      assert.equal(whResp.status, 200);
      const whText = await whResp.text();
      assert.equal(whText.includes(whHdrSecret), false);
      assert.equal(whText.includes(whBodySecret), false);
      assert.equal(whText.includes('NESTED_API_KEY_1100'), false);
      assert.ok(whText.includes('[REDACTED]'));

      // GET /bridges/events returns redacted records with zero leaked secrets
      const evResp = await fetch(`${manaBase}/bridges/events`);
      assert.equal(evResp.status, 200);
      const evText = await evResp.text();
      for (const secret of [
        discordTok, telegramTok, matrixTok,
        discordPathSec, telegramPathSec, matrixPathSec,
        'BLOCKED_TOK_99', whHdrSecret, whBodySecret, 'NESTED_API_KEY_1100',
      ]) {
        assert.equal(evText.includes(secret), false, `GET /bridges/events leaked secret: ${secret}`);
      }
      assert.ok(evText.includes('[REDACTED]'));
      const evJson = JSON.parse(evText);
      assert.equal(evJson.ok, true);
      assert.ok(evJson.count >= 8);
      assert.equal((await fetch(`${manaBase}/bridges/events?provider=bogus`)).status, 400);
    } finally {
      for (const s of bridgeServers) {
        await new Promise((r) => s.close(r));
      }
    }

    // 5m. Real espeak-ng TTS -> WAV PCM16 -> DSP LipSync -> live Sylphira -> real local STT CLI roundtrip
    const sttStubPath = path.join(tmpDir, 'mana_stt_stub.mjs');
    const sttTranscript = 'hello from espeak roundtrip verified';
    fs.writeFileSync(
      sttStubPath,
      [
        '#!/usr/bin/env node',
        "import fs from 'node:fs';",
        'const wavPath = process.argv[2];',
        'if (!wavPath) { process.stderr.write("missing wav path"); process.exit(2); }',
        'const buf = fs.readFileSync(wavPath);',
        "if (buf.length < 44 || buf.subarray(0, 4).toString('ascii') !== 'RIFF' || buf.subarray(8, 12).toString('ascii') !== 'WAVE') {",
        '  process.stderr.write("invalid RIFF/WAVE"); process.exit(3);',
        '}',
        'const audioFmt = buf.readUInt16LE(20);',
        'const bits = buf.readUInt16LE(34);',
        'if (audioFmt !== 1 || bits !== 16) { process.stderr.write("expected PCM16"); process.exit(4); }',
        `process.stdout.write(${JSON.stringify(sttTranscript)} + '\\n');`,
      ].join('\n'),
      { mode: 0o755 },
    );

    let manaVoice = null;
    try {
      const voiceEnv = { ...ecoEnv, MANA_STT_BIN: sttStubPath, TTS_PROVIDER: 'local' };
      manaVoice = await startJsonReadyProc(MANA_BIN, ['serve', '--host', '127.0.0.1', '--port', '0'], voiceEnv);
      const voiceBase = `http://127.0.0.1:${manaVoice.info.port}`;

      const espResp = await fetch(`${voiceBase}/tts/speak`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Hello from real espeak voice roundtrip!' }),
      });
      assert.equal(espResp.status, 200);
      const espJson = await espResp.json();
      assert.equal(espJson.ok, true);
      assert.equal(espJson.provider, 'espeak-ng', `expected real espeak-ng TTS, got ${espJson.provider}`);
      assert.equal(espJson.engineFallback, false);
      assert.equal(espJson.sampleRate, 22050);
      assert.equal(espJson.bitsPerSample, 16);
      assert.ok(espJson.samples > 1000, `expected real espeak samples > 1000, got ${espJson.samples}`);
      assert.ok(espJson.open > 0, `expected LipSync open > 0, got ${espJson.open}`);
      assert.ok(espJson.form > 0, `expected LipSync form > 0, got ${espJson.form}`);
      assert.ok(Array.isArray(espJson.visemes) && espJson.visemes.length > 0, 'expected non-empty visemes');
      assert.equal(espJson.avatarUpdated, true);
      assert.equal(espJson.shmActive, true);
      assert.ok(espJson.avatarFrameBytes > 0);
      const espWav = Buffer.from(espJson.wavBase64, 'base64');
      assert.equal(espWav.subarray(0, 4).toString('ascii'), 'RIFF');
      assert.equal(espWav.subarray(8, 12).toString('ascii'), 'WAVE');

      const rtSttResp = await fetch(`${voiceBase}/transcribe`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ audioBase64: espJson.wavBase64 }),
      });
      assert.equal(rtSttResp.status, 200);
      const rtSttJson = await rtSttResp.json();
      assert.equal(rtSttJson.ok, true);
      assert.equal(rtSttJson.provider, 'local-stt-cli');
      assert.equal(rtSttJson.text, sttTranscript);

      // Malformed JSON on /transcribe must fail closed with 400
      assert.equal((await fetch(`${voiceBase}/transcribe`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{bad-json',
      })).status, 400);
    } finally {
      await stopProc(manaVoice?.proc);
    }
  } finally {
    await stopProc(manaUi?.proc);
    await stopProc(mana?.proc);
    await stopProc(arcana?.proc);
    await stopProc(aether?.proc);
    await new Promise((r) => site.close(r));
  }
});
