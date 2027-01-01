import { execFileSync, spawn } from 'node:child_process';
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
const REPOS_ROOT = path.resolve(__dirname, '../../..');
const AETHER_BIN = process.env.MANA_AETHER_BIN || path.join(REPOS_ROOT, 'Aether/runelle/target/aether');
const ELYSIA_BIN = process.env.MANA_ELYSIA_BIN || path.join(REPOS_ROOT, 'Elysia/runelle/target/elysia');
const ARCANA_BIN = process.env.MANA_ARCANA_BIN || path.join(REPOS_ROOT, 'Arcana/runelle/target/arcana');
const FOLIO_BIN = process.env.MANA_FOLIO_BIN || path.join(REPOS_ROOT, 'Folio/runelle/target/folio');
const SYLPHIRA_BIN = process.env.MANA_SYLPHIRA_BIN || path.join(REPOS_ROOT, 'Sylphira/runelle/target/sylphira');
const TRIALS = 7;

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mana-eco-bench-'));
const activeProcs = new Set();

function cleanup() {
  for (const p of activeProcs) {
    try { p.kill('SIGKILL'); } catch {}
  }
  activeProcs.clear();
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
}
process.on('exit', cleanup);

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
function buildGguf(filePath) {
  const dim = 32, ffn = 32, nExp = 2;
  const vocab = ['<pad>', '<bos>', '<eos>', 'h', 'e', 'l', 'o', 'hello'];
  const w = new BinWriter();
  const tensors = [], dataParts = []; let offset = 0;
  function add(name, shape, seed) {
    const numel = shape.reduce((a, b) => a * b, 1);
    const fl = makeDetFloats(numel, seed);
    const b = Buffer.from(fl.buffer, fl.byteOffset, fl.byteLength);
    tensors.push({ name, ggufDims: [...shape].reverse(), offset }); dataParts.push(b); offset += b.length;
  }
  add('token_embd.weight', [vocab.length, dim], 11);
  add('output_norm.weight', [dim], 12);
  add('blk.0.attn_norm.weight', [dim], 13);
  add('blk.0.ffn_norm.weight', [dim], 14);
  add('blk.0.attn_q.weight', [dim, dim], 15);
  add('blk.0.attn_k.weight', [dim, dim], 16);
  add('blk.0.attn_v.weight', [dim, dim], 17);
  add('blk.0.attn_output.weight', [dim, dim], 18);
  add('blk.0.ffn_gate_inp.weight', [nExp, dim], 19);
  for (let e = 0; e < nExp; e++) {
    add(`blk.0.ffn_gate.${e}.weight`, [ffn, dim], 20 + e * 3);
    add(`blk.0.ffn_up.${e}.weight`, [ffn, dim], 21 + e * 3);
    add(`blk.0.ffn_down.${e}.weight`, [dim, ffn], 22 + e * 3);
  }
  w.u32(0x46554747); w.u32(3); w.u64(tensors.length); w.u64(14);
  w.str('general.architecture'); w.u32(8); w.str('llama');
  w.str('general.alignment'); w.u32(4); w.u32(32);
  w.str('llama.block_count'); w.u32(4); w.u32(1);
  w.str('llama.embedding_length'); w.u32(4); w.u32(dim);
  w.str('llama.attention.head_count'); w.u32(4); w.u32(2);
  w.str('llama.attention.head_count_kv'); w.u32(4); w.u32(2);
  w.str('llama.feed_forward_length'); w.u32(4); w.u32(ffn);
  w.str('llama.context_length'); w.u32(4); w.u32(128);
  w.str('llama.expert_count'); w.u32(4); w.u32(nExp);
  w.str('llama.expert_used_count'); w.u32(4); w.u32(2);
  w.str('llama.rope.freq_base'); w.u32(6); w.f32(10000.0);
  w.str('tokenizer.ggml.bos_token_id'); w.u32(4); w.u32(1);
  w.str('tokenizer.ggml.eos_token_id'); w.u32(4); w.u32(2);
  w.str('tokenizer.ggml.tokens'); w.strArray(vocab);
  for (const t of tensors) { w.str(t.name); w.u32(t.ggufDims.length); for (const d of t.ggufDims) w.u64(d); w.u32(0); w.u64(t.offset); }
  w.align(32); for (const dp of dataParts) w.raw(dp);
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
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  const raw = Buffer.alloc(h * (1 + w * 4));
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const o = y * (1 + w * 4) + 1 + x * 4;
    raw[o] = 100; raw[o + 1] = 180; raw[o + 2] = 255; raw[o + 3] = 255;
  }
  fs.writeFileSync(filePath, Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', zlib.deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0))]));
}

function median(vals) {
  const s = [...vals].sort((a, b) => a - b);
  return Number(s[Math.floor(s.length / 2)].toFixed(3));
}
function stats(vals) {
  const s = [...vals].sort((a, b) => a - b);
  return {
    median: Number(s[Math.floor(s.length / 2)].toFixed(3)),
    min: Number(s[0].toFixed(3)),
    max: Number(s[s.length - 1].toFixed(3)),
    trials: vals.map((v) => Number(v.toFixed(3))),
  };
}
function procRssKb(pid) {
  try {
    const txt = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    const m = txt.match(/^VmRSS:\s+(\d+)\s+kB/m);
    return m ? Number(m[1]) : 0;
  } catch { return 0; }
}
function procHwmKb(pid) {
  try {
    const txt = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    const m = txt.match(/^VmHWM:\s+(\d+)\s+kB/m);
    return m ? Number(m[1]) : 0;
  } catch { return 0; }
}
function findChildPid(parentPid, nameSub) {
  try {
    for (const ent of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(ent)) continue;
      const pid = Number(ent);
      const st = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
      const pm = st.match(/^PPid:\s+(\d+)/m);
      if (pm && Number(pm[1]) === parentPid) {
        const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
        if (cmd.includes(nameSub)) return pid;
      }
    }
  } catch {}
  return 0;
}

function startJsonProc(bin, args, env = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } });
    activeProcs.add(p);
    let err = '';
    p.stderr.on('data', (c) => { err += c.toString('utf8'); });
    const rl = readline.createInterface({ input: p.stdout });
    const t = setTimeout(() => { try { p.kill('SIGKILL'); } catch {} reject(new Error(`timeout ${bin}: ${err}`)); }, 10000);
    rl.once('line', (line) => { clearTimeout(t); resolve({ proc: p, info: JSON.parse(line) }); });
    p.once('exit', (code) => { clearTimeout(t); reject(new Error(`${bin} exit ${code}: ${err}`)); });
  });
}

function startElysiaServer(dir) {
  return new Promise((resolve, reject) => {
    const key = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    const p = spawn(ELYSIA_BIN, [dir, '1', 'serve', '127.0.0.1:0', '--once'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ELYSIA_KEY: key },
    });
    activeProcs.add(p);
    let out = '', err = '';
    const t = setTimeout(() => { try { p.kill('SIGKILL'); } catch {} reject(new Error(`elysia timeout: ${err}`)); }, 8000);
    p.stdout.on('data', (c) => {
      out += c.toString('utf8');
      if (/^listening /m.test(out)) { clearTimeout(t); resolve({ proc: p }); }
    });
    p.stderr.on('data', (c) => { err += c.toString('utf8'); });
    p.once('exit', (code) => { if (!/^listening /m.test(out)) { clearTimeout(t); reject(new Error(`elysia exit ${code}: ${err}`)); } });
  });
}

async function stopProc(p) {
  if (!p) return;
  if (p.exitCode === null && p.signalCode === null) {
    const ex = once(p, 'exit');
    try { p.kill('SIGTERM'); } catch {}
    await Promise.race([ex, new Promise((r) => setTimeout(r, 2000))]);
    if (p.exitCode === null && p.signalCode === null) try { p.kill('SIGKILL'); } catch {}
  }
  activeProcs.delete(p);
}

const ggufPath = path.join(tmpDir, 'tiny.gguf');
const spritePath = path.join(tmpDir, 'sprite.png');
const elysiaDir = path.join(tmpDir, 'elysia');
const elysiaSrvDir = path.join(tmpDir, 'elysia_srv');
buildGguf(ggufPath);
writeSpritePng(spritePath, 8, 8);
fs.mkdirSync(elysiaDir, { recursive: true });
fs.mkdirSync(elysiaSrvDir, { recursive: true });

const site = http.createServer((_, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end('<html><title>Bench</title><body><h1>OK</h1></body></html>');
});
site.listen(0, '127.0.0.1');
await once(site, 'listening');
const siteOrigin = `http://127.0.0.1:${site.address().port}`;

let aether = null, arcana = null, mana = null, elysiaSrv = null;
try {
  aether = await startJsonProc(AETHER_BIN, ['serve', '--model', ggufPath, '--model-id', 'bench-moe', '--host', '127.0.0.1', '--port', '0', '--vram-budget-mb', '4', '--ram-budget-mb', '8']);
  arcana = await startJsonProc(ARCANA_BIN, ['api', '--backend=folio', `--folio-broker=${FOLIO_BIN}`, '--port=0', '--token=bench-tok', '--allow-private-network', `--folio-allow-origin=${siteOrigin}`]);
  elysiaSrv = await startElysiaServer(elysiaSrvDir);

  const env = {
    MANA_HOST: '127.0.0.1',
    MANA_PORT: '0',
    MANA_ALLOW_REMOTE_AI: '0',
    MANA_ELYSIA_DIR: elysiaDir,
    MANA_ELYSIA_DEVICE: '1',
    MANA_ARCANA_ALLOWED_ORIGINS: siteOrigin,
    MANA_AETHER_BIN: AETHER_BIN,
    MANA_ELYSIA_BIN: ELYSIA_BIN,
    MANA_ARCANA_BIN: ARCANA_BIN,
    MANA_FOLIO_BIN: FOLIO_BIN,
    MANA_SYLPHIRA_BIN: SYLPHIRA_BIN,
    MANA_AETHER_URL: `http://127.0.0.1:${aether.info.port}`,
    MANA_AETHER_MODEL_ID: 'bench-moe',
    MANA_ARCANA_URL: arcana.info.endpoint,
    MANA_ARCANA_TOKEN: 'bench-tok',
    MANA_SYLPHIRA_MODEL: spritePath,
  };

  // Cold doctor --json (7 trials)
  const doctorMs = [];
  for (let i = 0; i < TRIALS; i++) {
    const t0 = performance.now();
    execFileSync(MANA_BIN, ['doctor', '--json'], { encoding: 'utf8', env: { ...process.env, ...env } });
    doctorMs.push(performance.now() - t0);
  }

  mana = await startJsonProc(MANA_BIN, ['serve', '--host', '127.0.0.1', '--port', '0'], env);
  const base = `http://127.0.0.1:${mana.info.port}`;

  // Warm up browser page & avatar
  await fetch(`${base}/browser-automation/navigate`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: `${siteOrigin}/` }),
  });

  // /health (7 trials)
  const healthMs = [];
  for (let i = 0; i < TRIALS; i++) {
    const t0 = performance.now();
    await (await fetch(`${base}/health`)).json();
    healthMs.push(performance.now() - t0);
  }

  // Full /reply pipeline (7 trials)
  const replyMs = [];
  for (let i = 0; i < TRIALS; i++) {
    const t0 = performance.now();
    const r = await (await fetch(`${base}/reply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 'bench-s', text: `hello photonic resonance ${i}`, maxTokens: 4 }),
    })).json();
    replyMs.push(performance.now() - t0);
    if (!r.avatarUpdated) throw new Error(`avatar did not update on trial ${i}`);
  }

  // /tts/speak WAV + DSP LipSync + live Sylphira (7 trials)
  const ttsMs = [];
  for (let i = 0; i < TRIALS; i++) {
    const t0 = performance.now();
    const r = await (await fetch(`${base}/tts/speak`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: `Hello Mana benchmark ${i}`, provider: 'synth' }),
    })).json();
    ttsMs.push(performance.now() - t0);
    if (!r.ok || !r.avatarUpdated) throw new Error(`tts/speak failed on trial ${i}`);
  }

  // BM25 /api/memory/search (7 trials)
  const bm25Ms = [];
  for (let i = 0; i < TRIALS; i++) {
    const t0 = performance.now();
    const r = await (await fetch(`${base}/api/memory/search?q=photonic+resonance`)).json();
    bm25Ms.push(performance.now() - t0);
    if (!Array.isArray(r.results)) throw new Error(`bm25 search failed on trial ${i}`);
  }

  // Simultaneous RSS of ALL 6 native Runelle binaries
  const folioPid = findChildPid(arcana.proc.pid, 'folio');
  const sylphiraPid = findChildPid(mana.proc.pid, 'sylphira');
  const rss = {
    mana_kb: procRssKb(mana.proc.pid),
    mana_peak_kb: procHwmKb(mana.proc.pid),
    aether_kb: procRssKb(aether.proc.pid),
    elysia_kb: procRssKb(elysiaSrv.proc.pid),
    arcana_kb: procRssKb(arcana.proc.pid),
    folio_kb: folioPid ? procRssKb(folioPid) : 0,
    sylphira_kb: sylphiraPid ? procRssKb(sylphiraPid) : 0,
  };
  rss.combined_6_kb = rss.mana_kb + rss.aether_kb + rss.elysia_kb + rss.arcana_kb + rss.folio_kb + rss.sylphira_kb;
  rss.combined_6_mb = Number((rss.combined_6_kb / 1024).toFixed(2));

  const out = {
    mana_binary_bytes: fs.statSync(MANA_BIN).size,
    trials: TRIALS,
    cold_doctor_json_ms: stats(doctorMs),
    health_ms: stats(healthMs),
    full_reply_pipeline_ms: stats(replyMs),
    tts_speak_lipsync_ms: stats(ttsMs),
    bm25_search_ms: stats(bm25Ms),
    rss,
    pids: {
      mana: mana.proc.pid,
      aether: aether.proc.pid,
      elysia: elysiaSrv.proc.pid,
      arcana: arcana.proc.pid,
      folio: folioPid,
      sylphira: sylphiraPid,
    },
  };
  console.log(JSON.stringify(out, null, 2));
} finally {
  await stopProc(mana?.proc);
  await stopProc(arcana?.proc);
  await stopProc(aether?.proc);
  await stopProc(elysiaSrv?.proc);
  await new Promise((r) => site.close(r));
}
