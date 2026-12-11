const { createHash } = require('node:crypto');
const { factTrust, factVisibility } = require('./acp-memory-store');
const { gateIsPublic } = require('./memory-gate');

const VERSION = 1;
const LOCATION = /^([A-Z][\w '’-]{0,79}) is located in ([A-Z][\w '’-]{0,79})\.$/;
const UNKNOWN = { label: 'Unknown', evidence: [] };

function evidenceOf(fact) {
  return {
    id: fact.id,
    key: fact.key,
    text: fact.text,
    source: fact.origin?.kind ?? 'legacy',
    updatedAt: fact.updatedAt ?? fact.createdAt ?? null,
    visibility: factVisibility(fact),
  };
}

function reviewId(kind, subject, evidence) {
  return createHash('sha256').update(JSON.stringify([VERSION, kind, subject, evidence])).digest('hex').slice(0, 24);
}

function locationEvidence(facts, now) {
  const locations = new Map();
  for (const fact of facts) {
    // A reviewed inference remains identifiable as an inference and cannot
    // become independent evidence for another two-hop suggestion.
    if (fact.status !== 'active' || !fact.id || fact.trigger || fact.invalidatedAt ||
        factTrust(fact) !== 'trusted' || (fact.expiresAt && !(Date.parse(fact.expiresAt) > now)) ||
        fact.epistemic === 'inferred' || fact.origin?.inferenceRule ||
        !['user_stated', 'vault_edit'].includes(fact.origin?.kind)) continue;
    const match = LOCATION.exec(fact.text);
    if (!match) continue;
    const [, subject, container] = match;
    const from = subject.toLowerCase();
    const to = container.toLowerCase();
    if (from === to || to === 'unknown') continue;
    if (!locations.has(from)) locations.set(from, new Map());
    const targets = locations.get(from);
    // Repeated statements of the same premise count once.
    if (!targets.has(to)) targets.set(to, { subject, container, evidence: evidenceOf(fact) });
  }
  return locations;
}

function reviewLocations(facts, now = Date.now()) {
  const locations = locationEvidence(facts, now);
  const activeClaims = new Set(facts.filter(fact => fact.status === 'active').map(fact => fact.text?.toLowerCase()));
  const usedKeys = new Set(facts.map(fact => fact.key));
  const hypotheses = [];
  for (const [from, targets] of locations) {
    const claims = [...targets.values()];
    const [{ subject }] = claims;
    if (claims.length > 1) {
      // A statement locating the same item in a city and its region need
      // not disagree. Unresolved alternatives are only a prompt to review.
      const nested = claims.some(({ container }) => claims.every(other =>
        other.container === container || locations.get(container.toLowerCase())?.has(other.container.toLowerCase())));
      if (nested) continue;
      const evidence = claims.map(claim => claim.evidence);
      hypotheses.push({
        id: reviewId('alternatives', subject, evidence),
        schemaVersion: VERSION,
        kind: 'alternatives',
        topic: subject,
        confidence: 'unresolved',
        alternatives: [...claims.map(claim => ({ label: claim.container, evidence: [claim.evidence] })), UNKNOWN],
      });
      continue;
    }

    const [[via, first]] = targets;
    const next = locations.get(via);
    if (next?.size !== 1) continue;
    const [[to, second]] = next;
    if (to === from || locations.get(to)?.has(from) || second.evidence.id === first.evidence.id) continue;
    const text = `${subject} is located in ${second.container}.`;
    if (activeClaims.has(text.toLowerCase())) continue;
    const evidence = [first.evidence, second.evidence];
    const id = reviewId('location-containment', subject, evidence);
    if (usedKeys.has(`derived-location-${id}`)) continue;
    hypotheses.push({
      id,
      schemaVersion: VERSION,
      kind: 'inference',
      topic: subject,
      text,
      confidence: 'supported-by-premises',
      alternatives: [{ label: second.container, evidence }, UNKNOWN],
    });
  }
  return hypotheses;
}

function groupEntries(entries) {
  const groups = new Map();
  for (const entry of entries) {
    const category = entry.category || 'other';
    if (!groups.has(category)) groups.set(category, []);
    groups.get(category).push(entry);
  }
  return [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([category, entries]) => ({ category, entries }));
}

function createMemoryWorkspace({ store, skillsStore, gate, now = Date.now }) {
  const isPublic = () => !gate || gateIsPublic(gate);
  const visibleHypotheses = (facts, publicOnly) => reviewLocations(facts, now()).filter(item =>
    !publicOnly || item.alternatives.every(option => option.evidence.every(source => source.visibility === 'public')));

  function inspect() {
    const publicScope = isPublic();
    const allFacts = store.listFacts();
    const facts = publicScope ? allFacts.filter(fact => factVisibility(fact) === 'public') : allFacts;
    return {
      publicScope,
      folders: {
        memory: groupEntries(facts.filter(fact => fact.status === 'active' || fact.status === 'pending').map(fact => ({
          id: fact.id,
          label: fact.key,
          description: fact.text,
          category: fact.category,
          status: fact.status,
          visibility: factVisibility(fact),
        }))),
        skills: groupEntries(publicScope ? [] : skillsStore.listSkills().map(skill => ({
          id: skill.name,
          label: skill.name,
          description: skill.description,
          category: skill.category,
          status: skill.status,
          visibility: 'private',
        }))),
      },
      hypotheses: visibleHypotheses(allFacts, publicScope),
    };
  }

  function confirm(id) {
    const facts = store.listFacts();
    const inference = visibleHypotheses(facts, isPublic()).find(item => item.kind === 'inference' && item.id === id);
    if (!inference) return null;
    const key = `derived-location-${id}`;
    const evidence = inference.alternatives[0].evidence;
    return store.rememberFact({
      key,
      text: inference.text,
      action: 'insert',
      source: 'human',
      origin: { kind: 'user_stated', inferenceRule: 'location-containment', evidenceFactIds: evidence.map(item => item.id) },
      // User review confirms evidence without turning an inference into a direct observation.
      epistemic: 'inferred',
      visibility: evidence.every(item => item.visibility === 'public') ? 'public' : 'private',
    });
  }

  function openSkill(name) {
    if (isPublic()) return null;
    const skill = skillsStore.viewSkill(name, { touch: false });
    if (!skill || skill.status === 'archived') return null;
    return { name: skill.name, body: skill.body };
  }

  function vaultView() {
    // The generated file may outlive a scope change. Only export explicitly
    // public premises. It is a Views/ file and never belongs to fact sync.
    const hypotheses = visibleHypotheses(store.listFacts(), true);
    const safe = text => String(text).replace(/[\r\n]/g, ' ').replace(/[\\<>\[\]*_`]/g, '\\$&');
    const lines = ['# Memory hypotheses', '', 'Evidence for manual review. Confidence is qualitative and uncalibrated.', ''];
    for (const hypothesis of hypotheses) {
      lines.push(`## ${safe(hypothesis.topic)}`, '', hypothesis.kind === 'inference' ? safe(hypothesis.text) : 'Multiple stated locations');
      for (const alternative of hypothesis.alternatives) {
        lines.push(`- ${safe(alternative.label)}`);
        for (const source of alternative.evidence) lines.push(`  - ${safe(source.key)} (${safe(source.source)}): ${safe(source.text)}`);
      }
      lines.push('');
    }
    if (!hypotheses.length) lines.push('No hypotheses supported by public memory.');
    return { rel: 'Views/Memory Hypotheses.md', body: `${lines.join('\n')}\n` };
  }

  return { inspect, confirm, openSkill, vaultView };
}

module.exports = { createMemoryWorkspace, reviewLocations };
