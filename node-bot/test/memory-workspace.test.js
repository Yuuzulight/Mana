const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const express = require('express');
const { createAcpMemoryStore } = require('../acp-memory-store');
const { createMemoryVault } = require('../memory-vault');
const { memoryFactsCapability } = require('../capabilities/memory-facts-capability');
const { createMemoryWorkspace } = require('../memory-workspace');
const { withServer } = require('./helpers');

function setup(t) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mana-memory-workspace-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const store = createAcpMemoryStore({ dataDir: path.join(scratch, 'memory') });
  const scope = { public: false };
  const skillLookups = [];
  const skillsStore = {
    listSkills: () => [{ name: 'personal-notes', description: 'Private workflow', category: 'notes', status: 'active' }],
    viewSkill(name, options) {
      skillLookups.push({ name, options });
      return { name, body: 'My private workflow.', status: 'active' };
    },
  };
  const workspace = createMemoryWorkspace({ store, skillsStore, gate: { isPublic: () => scope.public } });
  const add = (key, text, visibility = 'public', extra = {}) => store.rememberFact({
    key, text, visibility, origin: { kind: 'user_stated' }, category: 'projects', ...extra,
  });
  return { scratch, store, scope, skillLookups, workspace, add };
}

test('a suggestion has explicit sources and enters recall only when confirmed', t => {
  const { store, workspace, add } = setup(t);
  add('sensor-location', 'Sensor Alpha is located in Station Blue.', 'private');
  add('station-location', 'Station Blue is located in Region East.');
  add('regional-location', 'Region East is located in Country West.');
  const facts = store.listFacts();
  const review = workspace.inspect();
  const item = review.hypotheses.find(hypothesis => hypothesis.topic === 'Sensor Alpha');
  assert.equal(review.folders.memory[0].category, 'projects');
  assert.equal(item.schemaVersion, 1);
  assert.equal(item.text, 'Sensor Alpha is located in Region East.');
  assert.deepEqual(item.alternatives[0].evidence.map(source => source.key), ['sensor-location', 'station-location']);
  assert.deepEqual(item.alternatives[1], { label: 'Unknown', evidence: [] });
  assert.equal(store.listFacts().length, 3);

  const saved = workspace.confirm(item.id);
  const fact = store.listFacts().find(entry => entry.key === saved.key);
  assert.equal(fact.epistemic, 'inferred');
  assert.equal(fact.visibility, 'private');
  assert.equal(fact.status, 'active');
  assert.equal(fact.origin.inferenceRule, 'location-containment');
  assert.deepEqual(fact.origin.evidenceFactIds, facts.slice(0, 2).map(entry => entry.id));
  assert.equal(workspace.confirm(item.id), null);
  assert.equal(workspace.inspect().hypotheses.some(entry => entry.text === 'Sensor Alpha is located in Country West.'), false);
});

test('competing locations retain an unknown option, and unconfirmed or expired facts cannot become evidence', t => {
  const { workspace, add } = setup(t);
  add('sensor-one', 'Sensor Alpha is located in Station Blue.');
  add('sensor-two', 'Sensor Alpha is located in Station Green.');
  add('station-location', 'Station Blue is located in Region East.', 'public', { origin: { kind: 'model_inferred' } });
  add('station-duplicate', 'Station Blue is located in Region East.', 'public', { expiresAt: '2000-01-01' });
  const [item] = workspace.inspect().hypotheses;
  assert.equal(item.kind, 'alternatives');
  assert.equal(item.confidence, 'unresolved');
  assert.deepEqual(item.alternatives.map(alternative => alternative.label), ['Station Blue', 'Station Green', 'Unknown']);
  assert.equal(workspace.confirm(item.id), null);
});

test('edits invalidate old review IDs, and a public scope hides private facts and skills', t => {
  const { scope, skillLookups, workspace, add } = setup(t);
  add('sensor-location', 'Sensor Alpha is located in Station Blue.', 'private');
  add('station-location', 'Station Blue is located in Region East.');
  const [original] = workspace.inspect().hypotheses;
  assert.equal(workspace.openSkill('personal-notes').name, 'personal-notes');
  assert.deepEqual(skillLookups, [{ name: 'personal-notes', options: { touch: false } }]);
  scope.public = true;
  const publicView = workspace.inspect();
  assert.deepEqual(publicView.hypotheses, []);
  assert.deepEqual(publicView.folders.skills, []);
  assert.doesNotMatch(JSON.stringify(publicView), /Sensor Alpha|Private workflow/);
  assert.equal(workspace.openSkill('personal-notes'), null);
  assert.equal(skillLookups.length, 1);
  assert.equal(workspace.confirm(original.id), null);
  scope.public = false;
  add('station-location', 'Station Blue is located in Region West.');
  assert.equal(workspace.confirm(original.id), null);
  assert.equal(workspace.inspect().hypotheses[0].text, 'Sensor Alpha is located in Region West.');
});

test('vault view exports public evidence and edited view text never reimports', t => {
  const { scratch, store, workspace, add } = setup(t);
  const vaultDir = path.join(scratch, 'vault');
  fs.mkdirSync(vaultDir);
  add('sensor-location', 'Sensor Alpha is located in Station Blue.', 'private');
  add('station-location', 'Station Blue is located in Region East.');
  add('region-location', 'Region East is located in Country West.');
  const vault = createMemoryVault({ store, vaultDir, buildViews: () => [workspace.vaultView()] });
  vault.refreshViews();
  const viewPath = path.join(vaultDir, 'Views', 'Memory Hypotheses.md');
  const content = fs.readFileSync(viewPath, 'utf8');
  assert.match(content, /Station Blue is located in Country West/);
  assert.doesNotMatch(content, /Sensor Alpha/);
  fs.appendFileSync(viewPath, '\nA new asserted memory.');
  vault.sync();
  assert.equal(store.listFacts().length, 3);
});

test('workspace routes require local admin authorization and prohibit caching', async t => {
  const { store, workspace, add } = setup(t);
  add('sensor-location', 'Sensor Alpha is located in Station Blue.');
  add('station-location', 'Station Blue is located in Region East.');
  const app = express();
  memoryFactsCapability.registerRoutes(app, {
    acpMemoryStore: store,
    memoryWorkspace: workspace,
    checkAdminAuth(req, res) {
      if (req.headers['x-test-admin'] === 'yes') return true;
      res.status(401).end();
      return false;
    },
    isLocalAdminRequest: req => req.headers['x-test-local'] === 'yes',
  });
  await withServer(app, async baseUrl => {
    const url = baseUrl + '/admin/memory/workspace';
    assert.equal((await fetch(url)).status, 401);
    const admin = { 'x-test-admin': 'yes' };
    assert.equal((await fetch(url, { headers: admin })).status, 403);
    const headers = { ...admin, 'x-test-local': 'yes' };
    const response = await fetch(url, { headers });
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    const { hypotheses: [item] } = await response.json();
    const confirm = () => fetch(url + '/' + item.id + '/confirm', { headers, method: 'POST' });
    assert.equal((await confirm()).status, 200);
    assert.equal((await confirm()).status, 409);
  });
});
