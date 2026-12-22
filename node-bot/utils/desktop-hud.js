const { AsyncLocalStorage } = require('node:async_hooks');

const empty = () => ({ fresh: 0, cached: 0, requests: 0 });
const count = n => Number.isSafeInteger(n) && n >= 0;
// USD per million input tokens. Reject implausible overrides before multiplication.
function rate(value, fallback) {
  const n = typeof value === 'string' && value.trim() ? Number(value) : NaN;
  return Number.isFinite(n) && n >= 0 && n <= 10000 ? n : fallback;
}

// In-memory only. Attribute overlapping tool rounds by async call chain, never
// by whichever session most recently opened a desktop window.
function createUsage(env = process.env, now = Date.now) {
  const scope = new AsyncLocalStorage();
  const sessions = new Map();
  const minutes = new Map();
  const input = rate(env.MANA_REFERENCE_INPUT_USD_PER_M, 1);
  const cached = Math.min(input, rate(env.MANA_REFERENCE_CACHED_USD_PER_M, 0.1));
  function price({ fresh, cached: reused, requests }) {
    return { fresh, cached: reused, requests,
      apiUsd: (fresh * input + reused * cached) / 1e6,
      kvUsd: reused * (input - cached) / 1e6 };
  }
  function prune(minute) {
    for (const key of minutes.keys()) if (key <= minute - 60 || key > minute) minutes.delete(key);
  }
  function record(timing, capacity) {
    const { prompt_n: fresh, cache_n: reused = 0 } = timing || {};
    if (!count(fresh) || !count(reused)) return;
    const minute = Math.floor(now() / 60000);
    prune(minute);
    if (!minutes.has(minute)) minutes.set(minute, empty());
    const id = scope.getStore();
    const session = sessions.get(id) || empty();
    for (const total of [minutes.get(minute), session]) {
      total.fresh += fresh;
      total.cached += reused;
      total.requests++;
    }
    if (!id) return;
    const limit = timing.n_ctx || capacity;
    session.latest = { fresh, cached: reused, limit: count(limit) && limit > 0 ? limit : null };
    sessions.delete(id);
    sessions.set(id, session);
    if (sessions.size > 256) sessions.delete(sessions.keys().next().value);
    return session.latest;
  }
  function read(id) {
    prune(Math.floor(now() / 60000));
    const rolling = empty();
    for (const row of minutes.values()) for (const key of Object.keys(rolling)) rolling[key] += row[key];
    const session = sessions.get(id);
    return { session: price(session || empty()), latest: session?.latest || null,
      rolling: price(rolling), rates: { input, cached } };
  }
  return { run: (id, fn) => scope.run(id, fn), record, read };
}

const usage = createUsage();
function registerHud(app, authorize, coordinator, models, meter = usage, now = Date.now) {
  let next = 0, pending = false;
  app.get('/resources/hud', (req, res) => {
    if (!authorize(req, res)) return;
    const { active = [], memory = {} } = coordinator?.status() || {};
    // Both webviews share the probe. Never wait for hardware in the HTTP path.
    if (coordinator && !pending && now() >= next) {
      next = now() + 1000;
      pending = true;
      coordinator.refresh().catch(() => {}).finally(() => { pending = false; });
    }
    const reserved = key => active.reduce((sum, lease) => sum + (lease.estimate?.[key] || 0), 0);
    res.json({ ...meter.read(req.query.sessionId), memory,
      ramReserved: reserved('ramMb'), vramReserved: reserved('vramMb'),
      background: active.filter(lease => lease.background && lease.kind !== 'residency').length,
      profile: models.getActiveProfile() });
  });
}
module.exports = { createUsage, usage, registerHud };
