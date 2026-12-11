const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const express = require('express');
const { createLocalVoiceProfile, exclusiveSpeakerRanges, matchOwnSpeaker, unitVector } = require('../local-voice-profile');
const { createApprovalGate } = require('../approval-gate');
const { createDocumentAccess } = require('../document-access');
const { registerVoiceProfileRoutes } = require('../routes/voice-profile');
const { withServer } = require('./helpers');

const vectorA = [1, ...Array(15).fill(0)];
const vectorB = [0, 1, ...Array(14).fill(0)];
const ownTurn = { speaker: 1, startMs: 0, endMs: 5000 };
const otherTurn = { speaker: 2, startMs: 5100, endMs: 10000 };

test('only confident, unambiguous matches name the enrolled voice', () => {
  const profile = unitVector(vectorA);
  const closelyMatched = unitVector([0.96, 0.28, ...Array(14).fill(0)]);
  assert.equal(matchOwnSpeaker(profile, [{speaker: 1, vector: vectorA}, {speaker: 2, vector: vectorB}], 0.8, 0.1), 1);
  assert.equal(matchOwnSpeaker(profile, [{speaker: 1, vector: vectorA}, {speaker: 2, vector: closelyMatched}], 0.8, 0.1), null);
  assert.equal(matchOwnSpeaker(profile, [{speaker: 2, vector: vectorB}], 0.8, 0.1), null);
  assert.equal(unitVector(Array(16).fill(0)), null);
});

test('voice windows exclude overlapping and brief speech before extracting vectors', () => {
  assert.deepEqual(exclusiveSpeakerRanges([
    { speaker: 1, startMs: 0, endMs: 6500 },
    { speaker: 3, startMs: 2500, endMs: 3500 },
    { speaker: 2, startMs: 5700, endMs: 10500 },
  ]), [
    { speaker: 1, ranges: [[0, 2500], [3500, 5700]], voicedMs: 4700 },
    { speaker: 2, ranges: [[6500, 10500]], voicedMs: 4000 },
  ]);
});

test('profile stores only its own vector and model fingerprint, and never matches after clearing or a model change', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mana-own-voice-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const profilePath = path.join(directory, 'profile.json');
  const model = path.join(directory, 'embedding.onnx');
  await fs.writeFile(model, 'model revision A');
  const profile = createLocalVoiceProfile({
    profilePath,
    env: { MANA_VOICE_EMBEDDING_PYTHON: path.join(directory, 'python'), MANA_DIARIZATION_EMBEDDING_MODEL: model },
    diarize: async () => [ownTurn],
    execute: async (_bin, args) => {
      assert.equal(args[0], '-I');
      assert.equal(args[2], model);
      const windows = JSON.parse(args.at(-1));
      return { stdout: JSON.stringify(windows.map(group => group[0][0] === 0 ? vectorA : vectorB)) };
    },
  });
  assert.deepEqual(await profile.status(), { enrolled: false });
  await profile.enroll(path.join(directory, 'sample.wav'), 5000);
  const saved = JSON.parse(await fs.readFile(profilePath, 'utf8'));
  assert.deepEqual(Object.keys(saved), ['modelSha256', 'embedding']);
  assert.deepEqual(saved.embedding, vectorA);
  assert.equal(await profile.identify('approved recording', [ownTurn, otherTurn]), 1);
  await fs.writeFile(model, 'model revision B');
  assert.equal(await profile.identify('approved recording', [ownTurn, otherTurn]), null);
  await profile.clear();
  assert.deepEqual(await profile.status(), { enrolled: false });
  assert.equal(await profile.identify('approved recording', [ownTurn, otherTurn]), null);
});

test('clearing while enrolling prevents the in-flight sample from restoring a deleted profile', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mana-clear-enrollment-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const profilePath = path.join(directory, 'profile.json');
  const model = path.join(directory, 'embedding.onnx');
  await fs.writeFile(model, 'test model');
  let entered;
  const inFlight = new Promise(resolve => { entered = resolve; });
  let finish;
  const extraction = new Promise(resolve => { finish = resolve; });
  const profile = createLocalVoiceProfile({
    profilePath,
    env: { MANA_VOICE_EMBEDDING_PYTHON: path.join(directory, 'python'), MANA_DIARIZATION_EMBEDDING_MODEL: model },
    diarize: async () => [ownTurn],
    execute: () => { entered(); return extraction; },
  });
  const enrollment = assert.rejects(profile.enroll('approved sample', 5000), /cleared before it finished/);
  await inFlight;
  await profile.clear();
  finish({ stdout: JSON.stringify([vectorA]) });
  await enrollment;
  assert.deepEqual(await profile.status(), { enrolled: false });
});

test('local enrollment requires its own one-time file approval and never sends the sample or vector to clients', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mana-voice-profile-route-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, 'sample.wav');
  await fs.writeFile(filePath, 'approved fixture');
  const approvalGate = createApprovalGate({ dataDir: path.join(directory, 'approvals') });
  const documentAccess = createDocumentAccess({ approvalGate });
  let enrolled = false;
  let reads = 0;
  const app = express();
  app.use(express.json());
  registerVoiceProfileRoutes(app, {
    profile: {
      status: async () => ({ enrolled }),
      clear: async () => { enrolled = false; },
      enroll: async () => { enrolled = true; },
    },
    documentAccess,
    env: { ADMIN_TOKEN: 'voice-profile-test-admin' },
    normalize: async (file, _options, callback) => {
      reads++;
      assert.equal(file.buffer.toString(), 'approved fixture');
      await callback({ wavPath: filePath, durationMs: 5000 });
    },
  });
  const request = {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Admin-Token': 'voice-profile-test-admin' },
    body: JSON.stringify({ filePath }),
  };
  await withServer(app, async base => {
    assert.equal((await fetch(`${base}/voice-profile/enroll`, {
      ...request, headers: { ...request.headers, 'X-Forwarded-For': '203.0.113.8' },
    })).status, 403);
    assert.equal((await fetch(`${base}/voice-profile`)).status, 401);
    const pending = await (await fetch(`${base}/voice-profile/enroll`, request)).json();
    assert.equal(pending.status, 'pending');
    assert.equal(reads, 0);
    await approvalGate.decide(pending.requestIds[0], 'allow-once');
    const result = await (await fetch(`${base}/voice-profile/enroll`, request)).json();
    assert.deepEqual(result, { status: 'enrolled' });
    assert.equal(reads, 1);
    assert.equal((await (await fetch(`${base}/voice-profile/enroll`, request)).json()).status, 'pending');
    assert.equal(reads, 1);
    const cleared = await fetch(`${base}/voice-profile`, { method: 'DELETE', headers: request.headers });
    assert.deepEqual(await cleared.json(), { enrolled: false });
  });
});
