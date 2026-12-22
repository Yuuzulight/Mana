const test = require('node:test');
const assert = require('node:assert/strict');
const { createUsage, usage, registerHud } = require('../utils/desktop-hud');
const { createCompletions } = require('../ai/llama/completions');
const { createHardwareTelemetry } = require('../utils/resource-service');
const { createResourceCoordinator } = require('../utils/resource-coordinator');

test('interleaved session timings remain isolated and rolling totals expire by minute', async () => {
  let time = 0;
  const meter = createUsage({ MANA_REFERENCE_INPUT_USD_PER_M: '2', MANA_REFERENCE_CACHED_USD_PER_M: '0.5' }, () => time);
  await Promise.all(['a', 'b'].map((id, i) => meter.run(id, async () => {
    await new Promise(resolve => setImmediate(resolve));
    meter.record({ prompt_n: 100 + i, cache_n: 400, n_ctx: 8192 }, 4096);
  })));
  const a = meter.read('a');
  assert.deepEqual(a.latest, { fresh: 100, cached: 400, limit: 8192 });
  assert.equal(a.session.apiUsd, 0.0004);
  assert.equal(a.session.kvUsd, 0.0006);
  assert.equal(a.rolling.fresh, 201);
  assert.equal(meter.read('b').session.fresh, 101);
  time = 3600000;
  assert.equal(meter.read('a').rolling.requests, 0);
  assert.equal(meter.read('a').session.requests, 1);
  assert.equal(meter.read('new').latest, null);
});

test('missing and malformed samples cannot create usage or negative discounts', () => {
  const meter = createUsage({ MANA_REFERENCE_INPUT_USD_PER_M: '-1', MANA_REFERENCE_CACHED_USD_PER_M: '100' });
  meter.run('a', () => {
    for (const value of [null, {}, { prompt_n: NaN }, { prompt_n: 2, cache_n: -1 }]) meter.record(value);
    meter.record({ prompt_n: 0, cache_n: 20 }, 1024);
  });
  assert.equal(meter.read('a').rolling.requests, 1);
  assert.equal(meter.read('a').session.kvUsd, 0);
  assert.equal(meter.read('a').latest.limit, 1024);
});

test('real completion timing hook counts tool rounds once and preserves existing usage shape', () => {
  const state = {};
  const runtime = createCompletions({ state, env: { LLAMA_CONTEXT: '2048' } });
  usage.run('hud-tools', () => {
    runtime.logPromptCache('tool', { prompt_n: 5, cache_n: 12 });
    runtime.logPromptCache('stream', { prompt_n: 6, cache_n: 17 });
  });
  assert.deepEqual(state.lastPromptUsage, { promptN: 6, cacheN: 17, promptTokens: 23 });
  assert.equal(usage.read('hud-tools').session.requests, 2);
  assert.equal(usage.read('hud-tools').latest.limit, 2048);
});

test('GPU identity and total survive refresh, old hardware readings expire', async t => {
  let time = 100;
  const telemetry = createHardwareTelemetry({ now: () => time, run: async (_, args) => ({
    stdout: args[0].includes('memory.total') ? 'GPU-1, 4096, 12288' : 'GPU-2, 9999\nGPU-1, 3072',
  }) });
  const coordinator = createResourceCoordinator({ telemetry, now: () => time });
  t.after(() => coordinator.close());
  await coordinator.refresh();
  assert.deepEqual(coordinator.status().memory.vram, { used: 9216, total: 12288 });
  time += 6000;
  assert.deepEqual(coordinator.status().memory, {});
});

test('HUD route authenticates, coalesces windows and returns only aggregate leases', () => {
  let handler, probes = 0, result;
  const app = { get(path, fn) { assert.equal(path, '/resources/hud'); handler = fn; } };
  const active = ['job', 'job', 'residency'].map(kind => ({
    kind, owner: 'private-owner', background: true, estimate: { vramMb: 512, ramMb: 1024 },
  }));
  registerHud(app, req => req.allowed, {
    status: () => ({ active }), refresh: async () => { probes++; },
  }, { getActiveProfile: () => 'coding' });
  const res = { json: value => { result = value; } };
  handler({}, res);
  assert.equal(probes, 0);
  for (let i = 0; i < 2; i++) handler({ allowed: true, query: {} }, res);
  assert.equal(probes, 1);
  assert.equal(result.profile, 'coding');
  assert.equal(result.background, 2);
  assert.equal(result.vramReserved, 1536);
  assert.equal(result.ramReserved, 3072);
  assert.ok(!JSON.stringify(result).includes('private-owner'));
});
