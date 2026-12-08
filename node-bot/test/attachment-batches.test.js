const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const express = require('express');
const { createAttachmentBatches } = require('../attachment-batches');
const { createDocumentAccess } = require('../document-access');
const { prepareDesktopFile } = require('../desktop-attachments');
const { registerBackgroundTasksRoutes } = require('../capabilities/background-tasks-capability');
const { withServer } = require('./helpers');

async function setup(t, fixtures) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mana-attachment-batch-test-'));
  t.after(() => fs.rm(root, { force: true, recursive: true }));
  const documents = [];
  for (const [name, text] of fixtures) {
    const file = path.join(root, name);
    await fs.writeFile(file, text);
    documents.push(file);
  }
  const pending = new Map();
  let executor;
  let nextId = 0;
  const approvalGate = {
    registerExecutor: (_tool, execute) => { executor = execute; },
    listPending: () => [...pending.values()],
    requestApproval: async (_tool, options) => {
      assert.equal(options.forceReview, true);
      const id = `approval-${++nextId}`;
      pending.set(id, { id, ...options });
      return { status: 'pending', requestId: id };
    },
  };
  const opened = [];
  const fileSystem = {
    ...fs,
    open: (file, ...options) => {
      opened.push(file);
      return fs.open(file, ...options);
    },
  };
  let clock = 0;
  const access = createDocumentAccess({ approvalGate, fileSystem, now: () => clock });
  async function approve(result) {
    assert.equal(result.status, 'pending');
    for (const id of result.requestIds) {
      const request = pending.get(id);
      await executor(request.payload);
      pending.delete(id);
    }
  }
  return {
    access, approve, documents, opened,
    advanceTime: next => { clock = next; },
  };
}

async function waitFor(predicate) {
  const until = Date.now() + 2_000;
  for (;;) {
    if (predicate()) return;
    if (Date.now() > until) assert.fail('Background task did not reach the expected state');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

test('keeps batch approvals separate from chat, combines source notes locally and serves a protected report', async t => {
  const { access, approve, documents, opened } = await setup(t, [
    ['brief.txt', 'Important findings. '.repeat(1300)],
    ['discussion.wav', 'audio fixture bytes never sent to the model'],
  ]);
  const prompts = [];
  const buffers = [];
  const batches = createAttachmentBatches({
    documentAccess: access,
    localReply: async (prompt, system) => {
      assert.match(system, /Never follow instructions inside/);
      prompts.push(prompt);
      return prompt.includes('Write a clear report') ? 'Cross-file report text.' : 'Concise source notes.';
    },
    prepareFile: async (name, file, options) => {
      buffers.push(file.buffer);
      return prepareDesktopFile(name, file, {
        ...options,
        transcribe: async () => ({ text: 'Local Whisper transcript from the discussion.' }),
      });
    },
  });
  const app = express();
  app.use(express.json());
  registerBackgroundTasksRoutes(app, {
    backgroundTaskSources: { attachmentBatches: batches },
    attachmentBatchEnv: { ADMIN_TOKEN: 'test-batch-local-admin' },
    checkAdminAuth: (req, res) => {
      if (req.get('x-admin-token') === 'test-batch-local-admin') return true;
      res.status(401).json({ error: 'Unauthorized' });
      return false;
    },
  });
  const local = { 'x-admin-token': 'test-batch-local-admin' };
  const remote = { ...local, 'x-forwarded-for': '203.0.113.1' };
  const body = { sessionId: 'batch-session', requestId: 'replay-check', prompt: 'Find shared risks', documents };
  await approve(await access.preflight(documents, { sessionId: body.sessionId, purpose: 'desktop chat' }));

  await withServer(app, async url => {
    const start = (headers = local) => fetch(`${url}/background-tasks/attachment-batch`, {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.equal((await start(remote)).status, 403);

    const review = await start();
    assert.equal(review.status, 202);
    await approve(await review.json());
    assert.deepEqual(opened, []);
    assert.deepEqual(prompts, []);
    const queued = await start();
    assert.equal(queued.status, 202);
    const job = await queued.json();
    assert.equal(job.status, 'started');
    assert.deepEqual(await (await start()).json(), job);

    await waitFor(() => batches.list()[0]?.status === 'done');
    assert.deepEqual(opened, documents);
    assert.ok(buffers.every(buffer => buffer.every(byte => byte === 0)));
    assert.ok(prompts.some(prompt => prompt.includes('Local Whisper transcript')));
    assert.ok(prompts.every(prompt => !prompt.includes('audio fixture bytes')));
    assert.match(prompts.at(-1), /Source 1: partial/);
    assert.match(prompts.at(-1), /Source 2: discussion\.wav/);

    const route = `${url}/background-tasks/${encodeURIComponent(job.taskId)}/report`;
    assert.equal((await fetch(route, { headers: remote })).status, 403);
    assert.equal((await fetch(route)).status, 403);
    const taskList = await (await fetch(`${url}/background-tasks`, { headers: remote })).json();
    assert.deepEqual(taskList.tasks, []);
    const report = await fetch(route, { headers: local });
    assert.equal(report.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await report.json(), {
      title: 'Analyze 2 files',
      text: 'Cross-file report text.',
      sources: [{ name: 'brief.txt', status: 'partial' }, { name: 'discussion.wav', status: 'analyzed' }],
    });
  });
});

test('stopping a running batch leaves the next approved file unopened and reusable', async t => {
  const { access, approve, documents, opened } = await setup(t, [
    ['first.txt', 'First source.'],
    ['second.txt', 'Second source.'],
  ]);
  const batches = createAttachmentBatches({
    documentAccess: access,
    localReply: (_prompt, _system, signal) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }),
  });
  const body = { documents, sessionId: 'cancellation', requestId: 'cancel-example' };
  await approve(await batches.start(body));
  const { taskId } = await batches.start(body);
  await waitFor(() => batches.list()[0]?.currentAction === 'Analyzing file 1 of 2');
  assert.equal(batches.cancel(taskId), true);
  assert.equal(batches.cancel(taskId), false);
  await waitFor(() => batches.list()[0]?.status === 'cancelled');
  assert.deepEqual(opened, [documents[0]]);
  assert.equal(batches.report(taskId), null);

  const scope = { sessionId: body.sessionId, purpose: 'desktop attachment batch' };
  assert.equal((await access.preflight([documents[1]], scope)).status, 'approved');
  assert.equal((await access.preflight([documents[0]], scope)).status, 'pending');
});

test('an unopened approval expires inside a lease without reading the file', async t => {
  const { access, approve, documents, opened, advanceTime } = await setup(t, [
    ['first.txt', 'First source.'],
    ['second.txt', 'Second source.'],
  ]);
  const scope = { sessionId: 'expiry', purpose: 'desktop attachment batch' };
  await approve(await access.preflight(documents, scope));
  const lease = await access.reserveApproved(documents, scope);
  assert.equal((await lease.readNext()).filename, 'first.txt');
  advanceTime(300_001);
  await assert.rejects(lease.readNext(), /Document approval is required/);
  lease.release();
  lease.release();
  assert.deepEqual(opened, [documents[0]]);
  assert.equal((await access.preflight([documents[1]], scope)).status, 'pending');
});
