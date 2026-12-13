const test = require('node:test');
const assert = require('node:assert/strict');
const { createArcanaPageApiSession } = require('../arcana-page-api-session');

function clientFor(overrides = {}) {
  const calls = [];
  let sensitive = false;
  let current = { url: 'about:blank', title: '', text: '', elements: [] };
  const client = {
    calls,
    setSnapshot(value) { current = value; },
    setSensitive(value) { sensitive = value; },
    async snapshot() { return current; },
    async evaluate(_pageId, expression) { calls.push(['evaluate', expression]); return sensitive; },
    async navigate(_pageId, url) { calls.push(['navigate', url]); current = { ...current, url }; },
    async click(_pageId, ref) { calls.push(['click', ref]); },
    async fill(_pageId, ref, value) { calls.push(['fill', ref, value]); },
    async select(_pageId, ref, value) { calls.push(['select', ref, value]); },
    async press(_pageId, key) { calls.push(['press', key]); },
    async scroll(_pageId, dx, dy) { calls.push(['scroll', dx, dy]); },
    async back() { calls.push(['back']); },
    async logs() { calls.push(['logs']); return { console: [], network: [] }; },
    async setViewport(_pageId, width, height) { calls.push(['setViewport', width, height]); },
    async screenshot() { return Buffer.from('image'); },
    ...overrides,
  };
  return client;
}

test('Page API session formats snapshots and routes supported actions by ref', async () => {
  const client = clientFor();
  client.setSnapshot({ url: 'https://example.test', title: 'Example', text: 'Hello', elements: [
    { role: 'textbox', name: 'Search', reference: 'e1' },
    { role: 'button', name: 'Go', reference: 'e2' },
  ] });
  const session = createArcanaPageApiSession(client, 'page-1');
  const view = await session.snapshot();
  assert.deepEqual(view.elements, ['textbox "Search" [ref=e1]', 'button "Go" [ref=e2]']);
  assert.deepEqual((await session.find('Go button')).matches, ['button "Go" [ref=e2]']);
  await session.navigate('https://example.test/path');
  await session.click('e2');
  await session.type('e1', 'query', true);
  await session.select('e1', 'all');
  await session.hover('e1');
  await session.scroll('down');
  await session.back();
  assert.ok(client.calls.some(call => call[0] === 'navigate' && call[1] === 'https://example.test/path'));
  assert.ok(client.calls.some(call => call[0] === 'click' && call[1] === 'e2'));
  assert.ok(client.calls.some(call => call[0] === 'fill' && call[1] === 'e1' && call[2] === 'query'));
  assert.ok(client.calls.some(call => call[0] === 'press' && call[1] === 'Enter'));
  assert.ok(client.calls.some(call => call[0] === 'evaluate' && /mouseenter/.test(call[1])));
});

test('Page API session keeps the fresh sensitive-page credential gate fail closed', async () => {
  const client = clientFor();
  client.setSensitive('a password');
  const session = createArcanaPageApiSession(client, 'page-1');
  await assert.rejects(session.type('e1', 'secret'), /the user's to do/);
  await assert.rejects(session.click('e2'), /the user's to do/);
  client.setSensitive(null);
  await assert.rejects(session.type('e1', 'secret'), /could not check/);
  assert.equal(client.calls.some(call => ['click', 'fill'].includes(call[0])), false);
});

test('Page API snapshots show control state and identify password pages', async () => {
  const client = clientFor();
  client.setSnapshot({ elements: [
    { role: 'checkbox', reference: 'check', checked: true },
    { role: 'option', name: 'Option 2', reference: 'option', selected: true },
    { role: 'spinbutton', reference: 'number', value: '6' },
    { role: 'input', type: 'file', reference: 'file' },
    { role: 'input', type: 'password', reference: 'password', value: '[redacted]', sensitive: true },
  ] });
  const view = await createArcanaPageApiSession(client, 'page-1').snapshot();
  assert.equal(view.sensitive, 'a password');
  assert.deepEqual(view.elements, [
    'checkbox [checked] [ref=check]',
    'option "Option 2" [selected] [ref=option]',
    'spinbutton [ref=number]: "6"',
    'textbox "Choose file" [ref=file]',
    'textbox [ref=password]',
  ]);
});

test('Page API devtools reads wrapped Folio console and network events', async () => {
  const url = 'https://example.test/blocked.js';
  const client = clientFor({
    async logs() {
      return [
        { name: 'Network.requestWillBeSent', data: { url, method: 'GET' } },
        { name: 'Network.loadingFailed', data: { url, method: 'GET', errorText: 'Blocked by content resource policy.' } },
        { name: 'Runtime.consoleAPICalled', data: { type: 'warning', text: 'Script was blocked.' } },
      ];
    },
  });
  const session = createArcanaPageApiSession(client, 'page-1');
  assert.deepEqual((await session.devtools({ do: 'console' })).devtools, ['warning: Script was blocked.']);
  const network = await session.devtools({ do: 'network' });
  assert.equal(network.what, 'Network (1 requests, 1 failed)');
  assert.deepEqual(network.devtools, [`failed: GET ${url} -- Blocked by content resource policy.`]);
});

test('Page API session acts only on references in its latest snapshot', async () => {
  const client = clientFor();
  client.setSnapshot({ url: 'about:blank', title: '', text: '', elements: [{ role: 'button', name: 'Old', reference: 'e1' }] });
  const session = createArcanaPageApiSession(client, 'page-1');
  await session.snapshot();
  client.setSnapshot({ url: 'about:blank', title: '', text: '', elements: [{ role: 'button', name: 'New', reference: 'e2' }] });
  await session.snapshot();
  await assert.rejects(session.click('e1'), /isn't a ref from the latest page snapshot/);
  assert.equal(client.calls.some(call => call[0] === 'click'), false);
});

test('Page API vision click rejects a changed frame before acting', async () => {
  const png = Buffer.alloc(25);
  Buffer.from('89504e470d0a1a0a', 'hex').copy(png);
  png.writeUInt32BE(640, 16);
  png.writeUInt32BE(480, 20);
  const changed = Buffer.from(png);
  changed[24] = 1;
  let screenshots = 0;
  const client = clientFor({
    async screenshot() { return screenshots++ === 0 ? png : changed; },
    async clickAt() { assert.fail('changed frame should not be clicked'); },
  });
  const session = createArcanaPageApiSession(client, 'page-1');
  await assert.rejects(session.lookAndClick('button', () => ({ x: 10, y: 20 })), /page changed/);
});

test('Page API session recovers cleanly from stale_reference errors and invalidates old refs', async () => {
  let rejectOnce = true;
  const client = clientFor({
    async click(_pageId, ref) {
      client.calls.push(['click', ref]);
      if (rejectOnce) {
        rejectOnce = false;
        const err = new Error('Snapshot ref no longer exists');
        err.code = 'stale_reference';
        err.status = 409;
        throw err;
      }
    },
  });
  client.setSnapshot({
    url: 'https://example.test',
    title: 'Stale test',
    text: 'Ready',
    elements: [{ role: 'button', name: 'Go', reference: 'e1' }],
  });
  const session = createArcanaPageApiSession(client, 'page-1');
  await session.snapshot();
  await assert.rejects(session.click('e1'), (err) => err.code === 'stale_reference' && /take a fresh snapshot/.test(err.message));
  // Stale refs are cleared until the caller takes a fresh snapshot.
  await assert.rejects(session.click('e1'), /isn't a ref from the latest page snapshot/);
  client.setSnapshot({
    url: 'https://example.test',
    title: 'Stale test',
    text: 'Updated',
    elements: [{ role: 'button', name: 'Go', reference: 'e2' }],
  });
  await session.snapshot();
  await session.click('e2');
  assert.ok(client.calls.some((call) => call[0] === 'click' && call[1] === 'e2'));
});

test('Page API session preserves policy refusals from reference actions', async () => {
  const refusal = Object.assign(new Error('Navigation was refused by the origin policy.'), {
    code: 'policy_refused', status: 409,
  });
  const client = clientFor({ async click() { throw refusal; } });
  client.setSnapshot({ elements: [{ role: 'link', reference: 'e1' }] });
  const session = createArcanaPageApiSession(client, 'page-1');
  await session.snapshot();
  await assert.rejects(session.click('e1'), error => error === refusal);
  await assert.rejects(session.click('e1'), error => error === refusal);
});

test('Page API devtools formats console/network logs and routes viewport presets', async () => {
  const client = clientFor({
    async logs() {
      return {
        console: [
          { type: 'log', text: 'boot' },
          { type: 'error', text: 'boom' },
          { type: 'warning', text: 'careful' },
        ],
        network: [
          { method: 'GET', url: 'https://example.test/ok', status: 200, ms: 25 },
          { method: 'POST', url: 'https://example.test/fail', status: 502, ms: 120 },
        ],
      };
    },
  });
  client.setSnapshot({ url: 'https://example.test', title: 'Devtools', text: 'Body', elements: [] });
  const session = createArcanaPageApiSession(client, 'page-1');
  const consoleOut = await session.devtools({ do: 'console' });
  assert.deepEqual(consoleOut.devtools, ['error: boom', 'warning: careful', 'log: boot']);
  const netOut = await session.devtools({ do: 'network' });
  assert.deepEqual(netOut.devtools, [
    'failed: POST https://example.test/fail -- HTTP 502',
    'slow: 120 ms POST https://example.test/fail',
    'slow: 25 ms GET https://example.test/ok',
  ]);
  const vpOut = await session.devtools({ do: 'viewport', size: 'phone' });
  assert.equal(vpOut.title, 'Devtools');
  assert.ok(client.calls.some((call) => call[0] === 'setViewport' && call[1] === 390 && call[2] === 844));
});
