const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { EventEmitter } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const enginePath = require.resolve('../arcana-engine');
const engine = require('../arcana-engine');
let starts = 0;
let startError = null;
const children = [];
const handoffs = [];
const sockets = [];
let beforePageClose = null;
require.cache[enginePath].exports = {
  ...engine,
  async openArcanaDefaultBrowser(_env, url) { handoffs.push(url); },
  async startArcanaPageApi() {
    if (startError) throw startError;
    starts += 1;
    const child = new EventEmitter();
    child.exitCode = null;
    children.push(child);
    const pageId = `page-${starts}`;
    let pageNumber = 0;
    return {
      backend: 'folio', child,
      client: {
        async createPage() {
          pageNumber += 1;
          return { pageId: pageNumber === 1 ? pageId : `${pageId}-${pageNumber}` };
        },
        async closePage(_pageId, options) { await beforePageClose?.(options); },
        async snapshot() { return { url: 'about:blank', title: `Page ${pageId}`, text: 'Ready', elements: [] }; },
        async navigate(_pageId, url) { return { url }; },
        async evaluate() { return null; },
        connectEvents() {
          const sock = new EventEmitter();
          sock.terminated = false;
          sock.terminate = () => { sock.terminated = true; };
          sockets.push(sock);
          return sock;
        },
      },
      async stop() { child.exitCode = 0; child.emit('exit', 0, null); },
    };
  },
};
const plugin = require('../index');
test.after(() => { require.cache[enginePath].exports = engine; });

test('unexpected Arcana Page API exit invalidates the cached session and next call restarts', async () => {
  const deps = {
    env: { MANA_ARCANA_TRANSPORT: 'page-api', MANA_BROWSER_PROFILE_DIR: require('node:os').tmpdir() },
    ramPercent: () => 20, isGaming: () => false,
  };
  plugin._resetForTests();
  try {
    const stale = await plugin.getSession(deps);
    assert.equal((await stale.snapshot()).title, 'Page page-1');
    children[0].exitCode = 1;
    children[0].emit('exit', 1, null);
    await assert.rejects(stale.snapshot(), /session has closed/);
    const restarted = await plugin.getSession(deps);
    assert.equal((await restarted.snapshot()).title, 'Page page-2');
    assert.equal(starts, 2);
  } finally {
    await plugin.closeSession();
  }
});

test('explicit Page API takeover hands the requested URL to the OS browser and closes the managed session', async () => {
  const deps = {
    env: { MANA_ARCANA_TRANSPORT: 'page-api', MANA_BROWSER_PROFILE_DIR: require('node:os').tmpdir() },
    ramPercent: () => 20, isGaming: () => false,
  };
  plugin._resetForTests();
  try {
    const managed = await plugin.getSession(deps);
    const activeChild = children.at(-1);
    plugin.requestHandOver('Folio refused navigation', { ...deps, isGaming: () => true }, 'https://example.test/login');
    assert.equal(handoffs.length, 0);
    await plugin.takeOver(deps, 'https://old-page.test/');
    assert.deepEqual(handoffs, ['https://example.test/login']);
    assert.equal(activeChild.exitCode, 0);
    await assert.rejects(managed.snapshot(), /session has closed/);
    assert.deepEqual(plugin.takeOverStatus(), { active: false, needsYou: null });
  } finally {
    await plugin.closeSession();
  }
});

test('Page API startup waits for the preceding browser to finish closing', async () => {
  const deps = {
    env: { MANA_ARCANA_TRANSPORT: 'page-api', MANA_BROWSER_PROFILE_DIR: require('node:os').tmpdir() },
    ramPercent: () => 20, isGaming: () => false,
  };
  plugin._resetForTests();
  let release;
  const pendingClose = new Promise(resolve => { release = resolve; });
  let observed;
  const closeStarted = new Promise(resolve => { observed = resolve; });
  beforePageClose = async ({ signal }) => {
    observed(signal);
    await pendingClose;
    throw new Error('Page close failed');
  };
  try {
    await plugin.getSession(deps);
    const previous = children.at(-1);
    const startsBeforeClose = starts;
    const closing = plugin.closeSession();
    assert.ok(await closeStarted instanceof AbortSignal);
    const reopening = plugin.getSession(deps);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(starts, startsBeforeClose);
    release();
    await closing;
    await reopening;
    assert.equal(previous.exitCode, 0);
    assert.equal(starts, startsBeforeClose + 1);
  } finally {
    release();
    beforePageClose = null;
    await plugin.closeSession();
  }
});

test('Default Arcana entry path never loads playwright-core and forwards screencast events', async () => {
  const originalLoad = Module._load;
  const playwrightPath = require.resolve('../../../node-bot/node_modules/playwright-core');
  delete require.cache[playwrightPath];
  Module._load = function (request, parent, isMain) {
    if (String(request).includes('playwright')) {
      throw new Error(`Unexpected playwright load: ${request}`);
    }
    return originalLoad.apply(this, arguments);
  };
  const frames = [];
  const deps = {
    env: { MANA_BROWSER_PROFILE_DIR: os.tmpdir() },
    ramPercent: () => 20,
    isGaming: () => false,
    onScreencastFrame: (frame) => frames.push(frame),
  };
  plugin._resetForTests();
  sockets.length = 0;
  try {
    const session = await plugin.getSession(deps);
    assert.equal(sockets.length, 1);
    sockets[0].emit('message', Buffer.from(JSON.stringify({
      name: 'Page.screencastFrame',
      data: { data: 'ZmFrZQ==', sessionId: 42, metadata: { deviceWidth: 1280, deviceHeight: 720 } },
    })));
    assert.deepEqual(frames, [{ data: 'ZmFrZQ==', sessionId: 42, width: 1280, height: 720 }]);
    const view = await session.snapshot();
    assert.match(view.title, /^Page page-/);
    await plugin.closeSession();
    assert.equal(sockets[0].terminated, true);
  } finally {
    Module._load = originalLoad;
    await plugin.closeSession();
  }
});

test('Page API frames reconnect after a socket closes and stop when the session closes', async () => {
  const frames = [];
  const deps = {
    env: { MANA_BROWSER_PROFILE_DIR: os.tmpdir() },
    ramPercent: () => 20,
    isGaming: () => false,
    onScreencastFrame: frame => frames.push(frame),
  };
  plugin._resetForTests();
  sockets.length = 0;
  const frame = Buffer.from(JSON.stringify({
    name: 'Page.screencastFrame',
    data: { data: 'cG5n', metadata: { width: 800, height: 600 } },
  }));
  try {
    await plugin.getSession(deps);
    const first = sockets[0];
    first.emit('close');
    first.emit('message', frame);
    assert.deepEqual(frames, []);
    for (let i = 0; sockets.length < 2 && i < 50; i++) await delay(20);
    assert.equal(sockets.length, 2);
    sockets[1].emit('message', frame);
    assert.deepEqual(frames, [{ data: 'cG5n', sessionId: undefined, width: 800, height: 600 }]);

    sockets[1].emit('close');
    await plugin.closeSession();
    await delay(300);
    assert.equal(sockets.length, 2);
  } finally {
    await plugin.closeSession();
  }
});

test('A Page API that rejects frame subscriptions is not retried', async () => {
  const deps = {
    env: { MANA_BROWSER_PROFILE_DIR: os.tmpdir() },
    ramPercent: () => 20,
    isGaming: () => false,
    onScreencastFrame: () => assert.fail('An unsupported stream must not send frames'),
  };
  plugin._resetForTests();
  sockets.length = 0;
  try {
    const session = await plugin.getSession(deps);
    sockets[0].emit('unexpected-response', null, { statusCode: 501 });
    assert.equal(sockets[0].terminated, true);
    sockets[0].emit('close');
    await session.tab({ do: 'open', url: 'https://example.com' });
    await delay(300);
    assert.equal(sockets.length, 1);
    assert.equal((await session.snapshot()).text, 'Ready');
  } finally {
    await plugin.closeSession();
  }
});

test('Only the active Page API tab forwards frames to the Browser panel', async () => {
  const frames = [];
  const deps = {
    env: { MANA_BROWSER_PROFILE_DIR: os.tmpdir() },
    ramPercent: () => 20,
    isGaming: () => false,
    onScreencastFrame: frame => frames.push(frame.data),
  };
  const publish = (socket, data) => socket.emit('message', JSON.stringify({
    name: 'Page.screencastFrame', data: { data },
  }));
  plugin._resetForTests();
  sockets.length = 0;
  try {
    const session = await plugin.getSession(deps);
    await session.tab({ do: 'open', url: 'https://example.com' });
    publish(sockets[0], 'background');
    publish(sockets[1], 'second');
    await session.tab({ do: 'close', number: 2 });
    publish(sockets[1], 'closed');
    publish(sockets[0], 'first');
    assert.deepEqual(frames, ['second', 'first']);
    assert.equal(sockets[1].terminated, true);
  } finally {
    await plugin.closeSession();
  }
});

test('Arcana Page API startup failure surfaces clearly and never silently falls back to Edge', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mana-arcana-fail-'));
  const eventsFile = path.join(tmpDir, 'arcana-events.jsonl');
  const deps = {
    env: { MANA_BROWSER_PROFILE_DIR: tmpDir, MANA_ARCANA_EVENTS_FILE: eventsFile },
    ramPercent: () => 20,
    isGaming: () => false,
  };
  plugin._resetForTests();
  startError = new Error('Arcana binary missing');
  try {
    await assert.rejects(
      plugin.getSession(deps),
      /Arcana couldn't start: Arcana binary missing\. Edge fallback requires an explicit MANA_BROWSER_ENGINE=edge choice\./,
    );
    const events = fs.readFileSync(eventsFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'arcana_start_failed');
    assert.equal(events[0].transport, 'page-api');
  } finally {
    startError = null;
    await plugin.closeSession();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('desktop bridge scopes authenticated tabs, waits for a human and withdraws on disconnect or switch', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arcana-panel-'));
  const gate = require('../../../node-bot/approval-gate').createApprovalGate({ dataDir: dir });
  const deps = {
    env: { MANA_ARCANA_TRANSPORT: 'page-api', MANA_BROWSER_PROFILE_DIR: dir },
    ramPercent: () => 20, isGaming: () => false, approvalGate: gate,
    isLocalRestartRequest: req => req.local, checkAdminAuth: req => req.admin,
  };
  plugin._resetForTests();
  t.after(async () => {
    await plugin.closeSession();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const routes = {};
  plugin.registerRoutes({ post: (path, fn) => { routes[path] = fn; }, get() {} }, deps);
  const session = await plugin.getSession(deps);
  await session.snapshot();
  function send(action, scope = {}, admin = true) {
    const res = Object.assign(new EventEmitter(), {
      set() {}, json(data) { this.data = data; }, status() { return this; },
    });
    const done = routes['/browser/panel']({ local: true, admin, body: { ...scope, action } }, res).then(() => res.data);
    return { done, cancel: () => res.emit('close') };
  }
  const state = { op: 'state' };
  assert.equal(await send(state, {}, false).done, undefined);
  const { active, profile, sessionId, selectionId, history } = await send(state).done;
  assert.ok(profile && !profile.includes(dir));
  assert.equal(history.at(-1).op, 'snapshot');
  const scope = { sessionId, selectionId, active };
  const open = { op: 'open', url: 'https://example.org/' };
  assert.equal((await send(open, { ...scope, active: 'foreign' }).done).ok, false);
  assert.equal(gate.listPending().length, 0);
  const decide = async (action, decision) => {
    const request = send(action, scope);
    const { pending } = await send(state).done;
    assert.equal(pending.length, 1);
    assert.equal(gate.listPending()[0].forceReview, true);
    await gate.decide(pending[0].id, decision);
    return request.done;
  };
  assert.equal((await decide(open, 'deny')).code, 'approval_required');
  const list = async () => (await send({ op: 'tabs' }, scope).done).tabs.map(t => t.targetId);
  assert.deepEqual(await list(), [active]);
  const a = await decide(open, 'allow-session');
  const b = await decide({ ...open, before: a.pageId }, 'allow-once');
  assert.deepEqual(await list(), [active, b.pageId, a.pageId]);
  const pending = send({ op: 'handoff', url: open.url }, scope);
  const count = handoffs.length;
  pending.cancel();
  assert.equal((await pending.done).ok, false);
  assert.equal(handoffs.length, count);
  assert.equal((await decide({ op: 'handoff', url: open.url }, 'allow-once')).ok, true);
  assert.deepEqual(handoffs.slice(count), [open.url]);
  const waiting = send(open, scope);
  const activation = send({ op: 'activate', pageId: a.pageId }, scope);
  await gate.decide(gate.listPending().at(-1).id, 'allow-once');
  assert.equal((await activation.done).ok, true);
  assert.equal((await waiting.done).ok, false);
  assert.equal(gate.listPending().length, 0);
  assert.equal((await send(state).done).active, a.pageId);
  await session.tab({ do: 'switch', number: 1 });
  assert.equal((await send(state).done).active, active);
  assert.equal((await send(open, scope).done).ok, false);
});
