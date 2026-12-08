const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createApprovalGate } = require('../approval-gate');
const { createDocumentAccess } = require('../document-access');

function setup(t, overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mana-document-access-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'notes.txt');
  fs.writeFileSync(file, 'approved notes');
  const gate = createApprovalGate({ dataDir: path.join(dir, 'approvals') });
  return { file, gate, access: createDocumentAccess({ approvalGate: gate, ...overrides }) };
}

test('no filesystem operation occurs before explicit human approval, including with always-allow set', async t => {
  const blockedFs = new Proxy({}, { get() { assert.fail('read before approval'); } });
  const { gate, access, file } = setup(t, { fileSystem: blockedFs });
  gate.registerExecutor('document-read', () => ({ ok: true }));
  const remembered = await gate.requestApproval('document-read', {});
  await gate.decide(remembered.requestId, 'always-allow');
  assert.equal(gate.isAlwaysAllowed('document-read'), true);
  gate.registerExecutor('document-read', () => assert.fail('auto approved'));
  const first = await access.authorize(file);
  assert.equal(first.status, 'pending');
  assert.equal(gate.listPending()[0].forceReview, true);
  assert.equal((await access.authorize(file)).requestId, first.requestId);
  await gate.decide(first.requestId, 'deny');
  assert.equal((await access.authorize(file)).status, 'pending');
});

test('approved reads are one-use and scoped to the exact session and purpose', async t => {
  const { gate, access, file } = setup(t);
  const pending = await access.authorize(file, { sessionId: 'chat-a' });
  await gate.decide(pending.requestId, 'allow-once');
  assert.equal((await access.authorize(file, { sessionId: 'chat-b' })).status, 'pending');
  assert.equal((await access.authorize(file, { sessionId: 'chat-a', purpose: 'ingest' })).status, 'pending');
  const approved = await access.authorize(file, { sessionId: 'chat-a' });
  assert.equal(approved.status, 'approved');
  assert.equal(approved.buffer.toString(), 'approved notes');
  assert.equal(approved.filename, 'notes.txt');
  assert.equal((await access.authorize(file, { sessionId: 'chat-a' })).status, 'pending');
});

test('changed files require fresh approval and the opened handle is closed on failure', async t => {
  let closed = 0;
  const fileSystem = { ...fsp, async open(...args) {
    const handle = await fsp.open(...args);
    const close = handle.close.bind(handle);
    handle.close = async () => { closed += 1; return close(); };
    return handle;
  } };
  const { gate, access, file } = setup(t, { fileSystem });
  const pending = await access.authorize(file);
  await gate.decide(pending.requestId, 'allow-once');
  fs.writeFileSync(file, 'different content');
  await assert.rejects(access.authorize(file), /Document changed/);
  assert.equal(closed, 1);
  assert.equal((await access.authorize(file)).status, 'pending');
});

test('expired grants contain no buffers and cannot read content', async t => {
  let time = 0;
  const { gate, access, file } = setup(t, { now: () => time });
  const pending = await access.authorize(file);
  await gate.decide(pending.requestId, 'allow-once');
  time += 5 * 60 * 1000;
  assert.equal((await access.authorize(file)).status, 'pending');
});

test('approval queue is bounded and invalid scopes are rejected', async t => {
  const { access, file } = setup(t);
  await assert.rejects(access.authorize(file, { sessionId: {} }), /Invalid/);
  await assert.rejects(access.authorize('bad\0path'), /valid document/);
  for (let i = 0; i < 16; i += 1) assert.equal((await access.authorize(file, { sessionId: `session-${i}` })).status, 'pending');
  await assert.rejects(access.authorize(file, { sessionId: 'overflow' }), /Too many/);
});

test('failed attachment preparation releases an unchanged grant for one retry', async t => {
  const { gate, access, file } = setup(t);
  const scope = { sessionId: 'retry', purpose: 'desktop chat' };
  const approval = await access.preflight([file], scope);
  await gate.decide(approval.requestIds[0], 'allow-once');
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const first = access.readApproved([file], scope, async ([attachment]) => {
    assert.equal(attachment.buffer.toString(), 'approved notes');
    entered.resolve();
    await finish.promise;
    throw new Error('local transcription failed');
  });
  await entered.promise;
  await assert.rejects(access.readApproved([file], scope), /approval is required/i);
  finish.resolve();
  await assert.rejects(first, /local transcription failed/);
  assert.deepEqual(await access.preflight([file], scope), { status: 'approved', requestIds: [] });

  const prepared = await access.readApproved([file], scope, ([attachment]) => attachment.filename);
  assert.equal(prepared, 'notes.txt');
  assert.equal((await access.preflight([file], scope)).status, 'pending');
});

test('authenticated document API requires approval before returning content', async t => {
  const { file, gate } = setup(t);
  const { withServer, useTestAdminToken } = require('./helpers');
  const fetch = useTestAdminToken();
  const app = require('../server').createApp({ approvalGate: gate });
  await withServer(app, async baseUrl => {
    const request = () => fetch(`${baseUrl}/documents/extract`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filePath: file, sessionId: 'api-chat' }),
    });
    const initial = await request();
    assert.equal(initial.status, 202);
    const pending = await initial.json();
    assert.equal(pending.status, 'pending');
    await gate.decide(pending.requestId, 'allow-once');
    const approved = await request();
    assert.equal(approved.status, 200);
    const result = await approved.json();
    assert.equal(result.text, 'approved notes');
    assert.equal(result.fileName, 'notes.txt');
    assert.equal((await request()).status, 202);
  });
});

test('desktop preflight requires local auth and spends approvals once for ten files and ten images', async t => {
  let reads = 0;
  let calls = 0;
  const fileSystem = { ...fsp, async open(...args) {
    reads++;
    return fsp.open(...args);
  } };
  const { file, gate, access } = setup(t, { fileSystem });
  const secondFile = path.join(path.dirname(file), 'replacement.txt');
  const extraFiles = Array.from({ length: 8 }, (_, index) => path.join(path.dirname(file), `extra-${index}.txt`));
  extraFiles.forEach((filePath, index) => fs.writeFileSync(filePath, `extra document ${index}`));
  const images = Array.from({ length: 10 }, (_, index) => `data:image/png;base64,${Buffer.from(`image ${index}`).toString('base64')}`);
  const { MobileDeviceStore } = require('../mobile-device-store');
  const deviceStore = new MobileDeviceStore(path.join(path.dirname(file), 'devices.json'));
  const deviceToken = 'test-desktop-satellite';
  deviceStore.addDevice({ name: 'Paired laptop', token: deviceToken, deviceType: 'satellite' });
  fs.writeFileSync(secondFile, 'initial second document');
  const { withServer, useTestAdminToken } = require('./helpers');
  const fetch = useTestAdminToken();
  const app = require('../server').createApp({
    approvalGate: gate,
    documentAccess: access,
    deviceStore,
    capabilities: [require('../capabilities/approval-gate-capability').approvalGateCapability],
    getVisionStatus: () => ({ available: true }),
    chatAcceptsImages: () => true,
    buildAssistantReply: async (prompt, _screen, _context, _profile, sessionId, _mode, _preset, meta) => {
      calls++;
      assert.equal(sessionId, 'desktop-thread');
      assert.match(prompt, /approved notes/);
      assert.match(prompt, /replacement document text/);
      assert.doesNotMatch(prompt, /initial second document/);
      assert.deepEqual([...prompt.matchAll(/extra document (\d)/g)].map(match => Number(match[1])), [0, 1, 2, 3, 4, 5, 6, 7]);
      assert.deepEqual(meta.images, images);
      return 'All approved documents and images arrived.';
    },
  });
  await withServer(app, async baseUrl => {
    const request = { sessionId: 'desktop-thread', documents: [file, secondFile, ...extraFiles] };
    const post = (endpoint, { client = fetch, headers = {}, body = request } = {}) =>
      client(baseUrl + endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
      });
    const preflight = async () => (await post('/documents/preflight')).json();
    const approve = async id => {
      const response = await post(`/approvals/${id}/decide`, { body: { decision: 'allow-once' } });
      assert.equal(response.status, 200);
    };
    const stream = async (headers = {}, client = fetch, attachments = {}) => {
      const response = await post('/reply/stream', {
        client,
        headers,
        body: { ...request, requireDocumentApproval: true, images, ...attachments },
      });
      return (await response.text()).trim().split('\n').map(line => JSON.parse(line)).at(-1);
    };
    const forwarded = { 'x-forwarded-for': '203.0.113.10' };
    assert.equal((await post('/documents/preflight', { client: globalThis.fetch })).status, 401);
    assert.equal((await post('/documents/preflight', { headers: forwarded })).status, 403);
    const documents = [...request.documents, path.join(path.dirname(file), 'overflow.txt')];
    const overflow = await post('/documents/preflight', { body: { ...request, documents } });
    assert.equal(overflow.status, 400);
    assert.match((await overflow.json()).error, /between 1 and 10 files/);
    assert.match((await stream({}, fetch, { documents })).error, /between 1 and 10 files/);
    assert.match((await stream({}, fetch, { images: [...images, images[0]] })).error, /up to 10 images/);
    assert.deepEqual(gate.listPending(), []);
    assert.match((await stream()).error, /approval is required/i);
    assert.equal(calls, 0);

    const initial = await preflight();
    assert.equal(initial.status, 'pending');
    assert.equal(initial.requestIds.length, 10);
    assert.deepEqual(await preflight(), initial);
    for (const id of initial.requestIds) await approve(id);
    assert.deepEqual(await preflight(), { status: 'approved', requestIds: [] });
    assert.equal(reads, 0);
    assert.match((await stream(forwarded)).error, /only available from this PC/);
    assert.match((await stream({ 'x-device-token': deviceToken }, globalThis.fetch)).error, /admin-only/);
    assert.equal(reads, 0);

    // Replacement after preflight must fail before preparing a chat turn.
    fs.writeFileSync(secondFile, 'replacement document text');
    assert.match((await stream()).error, /approval is required/i);
    assert.equal(calls, 0);
    const refreshed = await preflight();
    assert.equal(refreshed.status, 'pending');
    assert.equal(refreshed.requestIds.length, 1);
    await approve(refreshed.requestIds[0]);

    const replies = await Promise.all([stream(), stream()]);
    assert.equal(replies.filter(reply => reply.reply === 'All approved documents and images arrived.').length, 1);
    assert.equal(replies.filter(reply => /approval is required/i.test(reply.error)).length, 1);
    assert.equal(calls, 1);
  });
});
