const fs = require("fs");
const path = require("path");
const {
  buildCompressPrompt,
  parseCompressedExcerpts,
} = require("./deep-research");

const INDEX_PATH = path.join(__dirname, "..", "data", "retriever_index.json");
// Issue #211: same flat truncation search() results always got, now the
// fallback when no compress function is supplied (or it fails).
const RAW_SNIPPET_CHARS = 800;
// Cap on how much raw file text feeds the compress prompt per result --
// keeps the batched compress call itself bounded even though the on-disk
// per-file cap (20000 chars, buildIndex/incrementalScan) is much larger.
const COMPRESS_EXCERPT_CHARS = 4000;

// Embedding settings
const USE_EMBEDDINGS =
  String(process.env.USE_EMBEDDINGS || "").toLowerCase() === "1" ||
  String(process.env.USE_EMBEDDINGS || "").toLowerCase() === "true";
const EMBEDDING_MODEL =
  process.env.EMBEDDING_MODEL ||
  process.env.OPENAI_EMBEDDING_MODEL ||
  "text-embedding-3-small";
const OPENAI_API_KEY =
  process.env.OPENAI_API_KEY || process.env.OPENAI_KEY || "";
const OPENAI_BASE_URL = process.env.OPENAI_BASE_URL || "https://api.openai.com";
// Merely having OPENAI_API_KEY set (e.g. for an unrelated feature) must not
// silently start billing OpenAI every time the local embedder happens to be
// down -- that fallback needs its own explicit opt-in.
const ALLOW_OPENAI_EMBEDDING_FALLBACK =
  String(process.env.RETRIEVER_EMBEDDER_OPENAI_FALLBACK || "").toLowerCase() === "1" ||
  String(process.env.RETRIEVER_EMBEDDER_OPENAI_FALLBACK || "").toLowerCase() === "true";

// Vector store adapter (FAISS or JS fallback)
const { createStore } = require("./vector-store");
const { QUERY_PROMPT } = require("../ai/embedder-runtime");
const VECTOR_STORE_DIR =
  process.env.VECTOR_STORE_DIR ||
  path.join(__dirname, "..", "tools", "vector_store");
const vectorStore = createStore({ dir: VECTOR_STORE_DIR });

function normalize(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokenize(text) {
  const n = normalize(text);
  if (!n) return [];
  return n.split(" ").filter(Boolean);
}

function termFreq(tokens) {
  const tf = Object.create(null);
  for (const t of tokens) tf[t] = (tf[t] || 0) + 1;
  return tf;
}

function ensureDataDir() {
  try {
    fs.mkdirSync(path.dirname(INDEX_PATH), { recursive: true });
  } catch (e) {}
}

function loadIndexSync() {
  try {
    if (!fs.existsSync(INDEX_PATH))
      return { version: 1, builtAt: null, entries: [], meta: {} };
    const txt = fs.readFileSync(INDEX_PATH, "utf8") || "";
    return JSON.parse(txt || "{}");
  } catch (e) {
    return { version: 1, builtAt: null, entries: [], meta: {} };
  }
}

async function saveIndex(idx) {
  try {
    ensureDataDir();
    const tmp = INDEX_PATH + ".tmp";
    await fs.promises.writeFile(tmp, JSON.stringify(idx, null, 2), "utf8");
    await fs.promises.rename(tmp, INDEX_PATH);
  } catch (e) {
    // ignore
  }
}

async function buildIndex(options = {}) {
  // Full rebuild: options: roots: array of absolute paths to scan; maxFiles, exts
  const roots =
    options.roots && options.roots.length
      ? options.roots
      : [process.env.RETRIEVER_INDEX_ROOT || path.resolve(__dirname, "..")];
  const exts = options.exts || [
    ".md",
    ".txt",
    ".py",
    ".js",
    ".json",
    ".mdx",
    ".html",
  ];
  const maxFiles = Number(
    options.maxFiles || Number(process.env.RETRIEVER_INDEX_MAX_FILES || 2000),
  );
  const entries = [];

  let seen = 0;

  async function scanDir(root) {
    try {
      const stats = await fs.promises.stat(root);
      if (stats.isFile()) {
        const ext = path.extname(root).toLowerCase();
        if (exts.includes(ext)) {
          await addFile(root);
        }
        return;
      }
    } catch (e) {
      return;
    }

    const walker = [root];
    while (walker.length && seen < maxFiles) {
      const cur = walker.pop();
      let names = [];
      try {
        names = await fs.promises.readdir(cur);
      } catch (e) {
        continue;
      }
      for (const name of names) {
        if (seen >= maxFiles) break;
        const p = path.join(cur, name);
        try {
          const st = await fs.promises.stat(p);
          if (st.isDirectory()) {
            walker.push(p);
            continue;
          }
          const ext = path.extname(p).toLowerCase();
          if (!exts.includes(ext)) continue;
          await addFile(p, st);
        } catch (e) {
          continue;
        }
      }
    }
  }

  async function addFile(p, st) {
    try {
      const stat = st || (await fs.promises.stat(p));
      const raw = await fs.promises.readFile(p, "utf8").catch(() => "");
      const text = String(raw).slice(0, 20000); // cap per file
      const tokens = tokenize(text);
      const tf = termFreq(tokens);
      const id = path.resolve(p);
      const entry = {
        id,
        path: id,
        mtime: stat.mtimeMs,
        tokens: Object.keys(tf),
        tf,
      };
      // optionally compute embedding (skip in tests)
      if (
        USE_EMBEDDINGS &&
        process.env.NODE_ENV !== "test" &&
        !process.env.NODE_TEST_CONTEXT &&
        OPENAI_API_KEY
      ) {
        try {
          const emb = await computeEmbedding(text);
          if (emb && Array.isArray(emb)) entry.embedding = emb;
        } catch (e) {}
      }
      entries.push(entry);
      seen += 1;
    } catch (e) {}
  }

  for (const r of roots) {
    await scanDir(r);
  }

  const idx = {
    version: 1,
    builtAt: new Date().toISOString(),
    entries,
    meta: { root: roots, exts, count: entries.length },
  };
  await saveIndex(idx);
  return idx;
}

async function incrementalScan(options = {}) {
  // Incrementally update existing index by scanning roots and comparing mtimes
  const roots =
    options.roots && options.roots.length
      ? options.roots
      : [process.env.RETRIEVER_INDEX_ROOT || path.resolve(__dirname, "..")];
  const exts = options.exts || [
    ".md",
    ".txt",
    ".py",
    ".js",
    ".json",
    ".mdx",
    ".html",
  ];
  const maxFiles = Number(
    options.maxFiles || Number(process.env.RETRIEVER_INDEX_MAX_FILES || 2000),
  );

  const idx = loadIndexSync();
  const map = Object.create(null);
  if (Array.isArray(idx.entries)) {
    for (const e of idx.entries) map[e.path] = e;
  }

  const added = [];
  const updated = [];
  const removed = [];
  let seen = 0;

  async function scanDir(root) {
    try {
      const stats = await fs.promises.stat(root);
      if (stats.isFile()) {
        const ext = path.extname(root).toLowerCase();
        if (exts.includes(ext)) {
          await upsertFile(root);
        }
        return;
      }
    } catch (e) {
      return;
    }

    const walker = [root];
    while (walker.length && seen < maxFiles) {
      const cur = walker.pop();
      let names = [];
      try {
        names = await fs.promises.readdir(cur);
      } catch (e) {
        continue;
      }
      for (const name of names) {
        if (seen >= maxFiles) break;
        const p = path.join(cur, name);
        try {
          const st = await fs.promises.stat(p);
          if (st.isDirectory()) {
            walker.push(p);
            continue;
          }
          const ext = path.extname(p).toLowerCase();
          if (!exts.includes(ext)) continue;
          await upsertFile(p, st);
        } catch (e) {
          continue;
        }
      }
    }
  }

  async function upsertFile(p, st) {
    try {
      const stat = st || (await fs.promises.stat(p));
      const abs = path.resolve(p);
      seen += 1;
      const prev = map[abs];
      if (prev && prev.mtime === stat.mtimeMs) {
        // unchanged
        return;
      }
      const raw = await fs.promises.readFile(p, "utf8").catch(() => "");
      const text = String(raw).slice(0, 20000);
      const tokens = tokenize(text);
      const tf = termFreq(tokens);
      const entry = {
        id: abs,
        path: abs,
        mtime: stat.mtimeMs,
        tokens: Object.keys(tf),
        tf,
      };
      map[abs] = entry;
      if (prev) updated.push(abs);
      else added.push(abs);
      // Optionally compute embedding (async) when enabled (skip during tests)
      if (USE_EMBEDDINGS && process.env.NODE_ENV !== "test" && !process.env.NODE_TEST_CONTEXT) {
        try {
          const emb = await computeEmbedding(text);
          if (emb && Array.isArray(emb)) map[abs].embedding = emb;
        } catch (e) {}
      }
    } catch (e) {
      // skip
    }
  }

  for (const r of roots) {
    await scanDir(r);
  }

  // detect removed files
  const pathsSeen = new Set(Object.keys(map));
  for (const p of Object.keys(map)) {
    try {
      if (!fs.existsSync(p)) {
        removed.push(p);
        delete map[p];
      }
    } catch (e) {}
  }

  const entries = Object.keys(map).map((k) => map[k]);
  const out = {
    version: 1,
    builtAt: new Date().toISOString(),
    entries,
    meta: {
      roots,
      exts,
      added: added.length,
      updated: updated.length,
      removed: removed.length,
      count: entries.length,
    },
  };
  await saveIndex(out);
  return {
    added,
    updated,
    removed,
    count: entries.length,
    builtAt: out.builtAt,
  };
}

// The GPU embedder (ai/embedder-runtime.js), wired in by server.js. When it
// is configured (MANA_EMBEDDER_MODEL) it serves every embedding here and the
// RETRIEVER_EMBEDDER_URL service / OpenAI fallback are not used, so vectors
// from two different models never end up side by side.
let gpuEmbedder = null;
function useEmbedder(embedder) {
  gpuEmbedder = embedder || null;
}

// Starts the GPU embedder ahead of use, when embeddings are on at all.
function warmEmbedder() {
  if (USE_EMBEDDINGS) gpuEmbedder?.warm();
}

// Names the model behind computeEmbeddings() for callers that cache vectors:
// "" for the RETRIEVER_EMBEDDER_URL service (what older caches hold).
function embeddingModelId() {
  return gpuEmbedder ? gpuEmbedder.modelId() : "";
}

async function computeEmbedding(text, options) {
  const res = await computeEmbeddings([String(text || "").slice(0, 8192)], options);
  return Array.isArray(res) && res.length ? res[0] : null;
}

// inputs: array of strings. options.query: they are search queries (a user
// message, a search string), not stored documents -- Qwen3-Embedding embeds
// queries with an instruction, documents without (ai/embedder-runtime.js).
async function computeEmbeddings(inputs, { query = false } = {}) {
  // NOTE: intentionally NODE_ENV-only, not NODE_TEST_CONTEXT -- see
  // test/retriever-embeddings-local-shapes.test.js and
  // -openai-fallback.test.js's withRetrieverIndex() helper, which
  // deliberately `delete process.env.NODE_ENV` (but never clears
  // NODE_TEST_CONTEXT) specifically to defeat this guard and exercise the
  // real HTTP-calling logic below against a fake local server. Adding a
  // NODE_TEST_CONTEXT fallback here breaks that deliberate test technique.
  if (!USE_EMBEDDINGS) return inputs.map(() => null);
  if (process.env.NODE_ENV === "test") return inputs.map(() => null);
  if (gpuEmbedder?.isEnabled()) {
    return gpuEmbedder.embed(inputs.map((t) => String(t || "").slice(0, 8192)), { query });
  }

  const embedderUrl = (
    process.env.RETRIEVER_EMBEDDER_URL || "http://127.0.0.1:9001"
  ).replace(/\/$/, "");
  const embedderSecret = process.env.RETRIEVER_EMBEDDER_SECRET || null;

  // The configured batch endpoint can also be hosted externally.
  try {
    const url = embedderUrl + "/embed";
    const privacy = require("../utils/cloud-privacy-proxy").createCloudPrivacyProxy(url, { apiKey: embedderSecret });
    const resp = await fetch(url, {
      method: "POST",
      redirect: "error",
      headers: Object.assign(
        { "Content-Type": "application/json" },
        embedderSecret ? { Authorization: "Bearer " + embedderSecret } : {},
      ),
      body: JSON.stringify(privacy.protect({
        inputs: inputs.map((t) => String(t || "").slice(0, 8192)),
        // local_embedder.py applies it only when it runs Qwen3-Embedding.
        ...(query ? { query_prompt: QUERY_PROMPT } : {}),
      })),
    });
    if (resp.ok) {
      const j = await resp.json();
      // Issue #195: local_embedder.py wraps its response as
      // {embeddings: [[float,...],...]}, but huggingface/text-embeddings-
      // inference's /embed (a real candidate replacement) returns a bare
      // [[float,...],...] array instead -- accept either shape rather than
      // silently returning nulls against a compatible-but-differently-
      // shaped embedder.
      const embeddings = Array.isArray(j)
        ? j
        : Array.isArray(j?.embeddings)
          ? j.embeddings
          : null;
      if (embeddings) return embeddings.map((arr) => (Array.isArray(arr) ? arr : null));
    }
  } catch (e) {
    // local embedder not available
  }

  // Fallback to OpenAI batch embeddings -- opt-in only, see
  // ALLOW_OPENAI_EMBEDDING_FALLBACK above.
  if (!ALLOW_OPENAI_EMBEDDING_FALLBACK || !OPENAI_API_KEY) {
    return inputs.map(() => null);
  }
  try {
    const url =
      (OPENAI_BASE_URL || "https://api.openai.com").replace(/\/$/, "") +
      "/v1/embeddings";
    const privacy = require("../utils/cloud-privacy-proxy").createCloudPrivacyProxy(url, { apiKey: OPENAI_API_KEY });
    const body = JSON.stringify(privacy.protect({
      model: EMBEDDING_MODEL,
      input: inputs.map((t) => String(t || "").slice(0, 8192)),
    }));
    const resp = await fetch(url, {
      method: "POST",
      redirect: "error",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + OPENAI_API_KEY,
      },
      body,
    });
    if (!resp.ok) return inputs.map(() => null);
    const j = await resp.json();
    if (j && Array.isArray(j.data)) {
      return j.data.map((d) =>
        d && Array.isArray(d.embedding) ? d.embedding : null,
      );
    }
  } catch (e) {
    return inputs.map(() => null);
  }
  return inputs.map(() => null);
}

function dot(a, b) {
  let s = 0.0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) s += (a[i] || 0) * (b[i] || 0);
  return s;
}

function norm(a) {
  let s = 0.0;
  for (let i = 0; i < a.length; i++) s += (a[i] || 0) * (a[i] || 0);
  return Math.sqrt(s);
}

function cosineSim(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || !a.length || !b.length)
    return 0;
  const d = dot(a, b);
  const na = norm(a);
  const nb = norm(b);
  if (!na || !nb) return 0;
  return d / (na * nb);
}

function scoreTf(queryTokens, entry) {
  if (!queryTokens.length) return 0;
  let s = 0;
  const tf = entry.tf || {};
  for (const t of queryTokens) s += tf[t] || 0;
  return s;
}

function searchSync(query, k = 5) {
  const idx = loadIndexSync();
  return searchEntries(query, idx?.entries, k);
}

function searchEntries(query, entries, k = 5) {
  if (!Array.isArray(entries) || entries.length === 0)
    return [];
  // If embeddings present, prefer embedding-based search synchronously is not supported here
  const qtokens = tokenize(query);
  const scored = entries.map((e) => ({ e, score: scoreTf(qtokens, e) }));
  scored.sort((a, b) => b.score - a.score);
  const top = scored
    .filter((s) => s.score > 0)
    .slice(0, k)
    .map((s) => ({ id: s.e.id, path: s.e.path, score: s.score }));
  return top;
}

// Issue #211: shared by all three search() branches below (each did the
// same read-file-then-flat-truncate work, just from a different score
// source) -- reads each candidate's file once, then, if a compress
// function is supplied, condenses every result in one batched call
// (deep-research.js's own buildCompressPrompt/parseCompressedExcerpts
// shape) instead of every result flat-truncating to RAW_SNIPPET_CHARS.
// A missing compress function, a response that doesn't cover every
// result, or the call itself failing all fall back to the flat-truncated
// snippet -- a search must never break over a compression failure.
async function buildSnippets(tops, query, compress) {
  const out = [];
  for (const t of tops) {
    let raw = "";
    try {
      raw = await fs.promises.readFile(t.path, "utf8");
    } catch (e) {
      raw = "";
    }
    out.push({
      id: t.id,
      path: t.path,
      score: t.score,
      snippet: String(raw).slice(0, RAW_SNIPPET_CHARS),
      _raw: raw,
    });
  }

  if (typeof compress === "function" && out.some((r) => r._raw)) {
    try {
      const sources = out.map((r, i) => ({
        index: i + 1,
        url: r.path,
        title: path.basename(r.path),
        excerpt: String(r._raw || "").slice(0, COMPRESS_EXCERPT_CHARS),
      }));
      const raw = await compress(buildCompressPrompt(query, sources));
      const compressed = parseCompressedExcerpts(raw);
      for (let i = 0; i < out.length; i += 1) {
        const c = compressed.get(i + 1);
        if (c) out[i].snippet = c;
      }
    } catch (e) {
      // keep the flat-truncated snippets already set above
    }
  }

  return out.map(({ _raw, ...rest }) => rest);
}

async function search(query, k = 5, options = {}) {
  const compress = options.compress;
  // If embeddings are enabled and index entries have embeddings, perform embedding search
  const idx = loadIndexSync();
  const hasEmbedding =
    idx &&
    Array.isArray(idx.entries) &&
    idx.entries.length &&
    Array.isArray(idx.entries[0].embedding);
  if (USE_EMBEDDINGS && hasEmbedding) {
    // compute query embedding
    const qembed = await computeEmbedding(query, { query: true });
    if (!qembed) {
      // fall back to tf search
      return buildSnippets(searchSync(query, k), query, compress);
    }
    // score by cosine similarity
    const scored = [];
    for (const e of idx.entries) {
      if (!Array.isArray(e.embedding)) continue;
      const s = cosineSim(qembed, e.embedding);
      scored.push({ e, score: s });
    }
    scored.sort((a, b) => b.score - a.score);
    const top = scored
      .slice(0, k)
      .map((t) => ({ id: t.e.id, path: t.e.path, score: t.score }));
    return buildSnippets(top, query, compress);
  }
  // fallback to tf
  return buildSnippets(searchSync(query, k), query, compress);
}

async function buildVectorStore(options = {}) {
  // Build or rebuild a separate vector store from entries which contain embeddings
  const storeDir = options.dir || VECTOR_STORE_DIR;
  const store = createStore ? createStore({ dir: storeDir }) : null;
  if (!store) return { ok: false, reason: "no_vector_store" };
  await store.init();
  await store.load();
  const idx = loadIndexSync();
  const entries = Array.isArray(idx.entries) ? idx.entries : [];
  let added = 0;
  for (const e of entries) {
    if (e && Array.isArray(e.embedding) && e.embedding.length) {
      try {
        await store.add(e.id, e.embedding, { path: e.path });
        added += 1;
      } catch (err) {
        // ignore individual failures
      }
    }
  }
  try {
    if (typeof store.buildIndex === "function") await store.buildIndex();
    await store.save();
  } catch (e) {}
  const cnt = await store.count();
  // persist a small metadata file in the store directory so admin UI can show lastBuilt
  try {
    const metaFile = path.join(storeDir, "vector_store_meta.json");
    const metaObj = {
      lastBuilt: new Date().toISOString(),
      added,
      count: cnt,
    };
    try {
      await fs.promises.mkdir(storeDir, { recursive: true });
    } catch (e) {}
    await fs.promises.writeFile(
      metaFile,
      JSON.stringify(metaObj, null, 2),
      "utf8",
    );
  } catch (e) {
    // ignore metadata write failures
  }
  return { ok: true, added, count: cnt };
}

module.exports = {
  searchEntries,
  tokenize,
  termFreq,
  buildIndex,
  incrementalScan,
  buildVectorStore,
  search,
  searchSync,
  buildSnippets,
  loadIndexSync,
  INDEX_PATH,
  computeEmbedding,
  computeEmbeddings,
  embeddingModelId,
  useEmbedder,
  warmEmbedder,
  cosineSim,
  saveIndex,
};
