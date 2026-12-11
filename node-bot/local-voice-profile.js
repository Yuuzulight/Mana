const { execFile } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const { createReadStream } = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const { promisify } = require('node:util');
const { diarizeAttachmentAudio } = require('./audio-diarization');

const runFile = promisify(execFile);
const MIN_VOICED_MS = 4000;
const MAX_PROFILE_BYTES = 40000;
const MAX_SPEAKERS = 8;
const EMBEDDING_SCRIPT = path.join(__dirname, 'tools', 'voice_embedding.py');
const SETUP_ERROR = 'Voice enrollment needs the local Sherpa-ONNX Python environment and speaker models. See the local speaker labels setup guide.';

class VoiceProfileError extends Error {}

function unitVector(values) {
  if (!Array.isArray(values) || values.length < 16 || values.length > 1024 ||
      !values.every(Number.isFinite)) return null;
  const length = Math.hypot(...values);
  if (!Number.isFinite(length) || length < Number.EPSILON) return null;
  return values.map(value => value / length);
}

function matchOwnSpeaker(profile, candidates, minSimilarity, margin) {
  const ranked = [];
  for (const { speaker, vector } of candidates) {
    const unit = unitVector(vector);
    if (unit?.length !== profile.length) continue;
    const confidence = unit.reduce((sum, value, index) => sum + value * profile[index], 0);
    ranked.push({ speaker, confidence });
  }
  ranked.sort((a, b) => b.confidence - a.confidence);
  const [best, next] = ranked;
  return best && best.confidence >= minSimilarity && (!next || best.confidence - next.confidence >= margin)
    ? best.speaker
    : null;
}

// Use only portions where the diarizer found exactly one speaker. An
// embedding containing two overlapping voices must never name either voice.
function exclusiveSpeakerRanges(turns) {
  const bySpeaker = new Map();
  const boundaries = [...new Set(turns.flatMap(turn => [turn.startMs, turn.endMs]))].sort((a, b) => a - b);
  for (let index = 1; index < boundaries.length; index++) {
    const start = boundaries[index - 1];
    const end = boundaries[index];
    const speakers = new Set(
      turns.filter(turn => turn.startMs < end && turn.endMs > start).map(turn => turn.speaker),
    );
    if (speakers.size !== 1) continue;
    const speaker = speakers.values().next().value;
    const entry = bySpeaker.get(speaker) || { speaker, voicedMs: 0, ranges: [] };
    const last = entry.ranges.at(-1);
    if (last?.[1] === start) last[1] = end;
    else entry.ranges.push([start, end]);
    entry.voicedMs += end - start;
    bySpeaker.set(speaker, entry);
  }
  return [...bySpeaker.values()].filter(entry => entry.voicedMs >= MIN_VOICED_MS);
}

async function fingerprintModel(model) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(model)) hash.update(chunk);
  return hash.digest('hex');
}

function safeThreshold(value, fallback, floor) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= floor && parsed <= 1 ? parsed : fallback;
}

function createLocalVoiceProfile({
  env = process.env, execute = runFile, diarize = diarizeAttachmentAudio,
  profilePath = path.join(env.MANA_USER_DATA_DIR || path.join(__dirname, 'data'), 'own-voice-profile.json'),
} = {}) {
  const minSimilarity = safeThreshold(env.MANA_VOICE_MATCH_MIN_SIMILARITY, 0.80, 0.75);
  const minMargin = safeThreshold(env.MANA_VOICE_MATCH_MARGIN, 0.10, 0.08);
  const python = env.MANA_VOICE_EMBEDDING_PYTHON;
  const model = env.MANA_DIARIZATION_EMBEDDING_MODEL;
  let profileRevision = 0;
  let enrollmentActive = false;
  let profileMutation = Promise.resolve();

  function mutateProfile(operation) {
    const pending = profileMutation.then(operation);
    profileMutation = pending.catch(() => {});
    return pending;
  }

  async function loadProfile() {
    try {
      const stat = await fs.stat(profilePath);
      if (!stat.isFile() || stat.size > MAX_PROFILE_BYTES) return null;
      const value = JSON.parse(await fs.readFile(profilePath, 'utf8'));
      const vector = unitVector(value?.embedding);
      return vector && /^[a-f0-9]{64}$/.test(value.modelSha256) ? { vector, modelSha256: value.modelSha256 } : null;
    } catch {
      return null;
    }
  }

  async function extract(wavPath, candidates, signal) {
    if (!python || !model || !path.isAbsolute(python) || !path.isAbsolute(model)) {
      throw new VoiceProfileError(SETUP_ERROR);
    }
    try {
      const { stdout } = await execute(python, [
        '-I', EMBEDDING_SCRIPT, model, wavPath, JSON.stringify(candidates.map(entry => entry.ranges)),
      ], { signal, timeout: 30000, killSignal: 'SIGKILL', windowsHide: true, maxBuffer: 256 * 1024 });
      signal?.throwIfAborted();
      const vectors = JSON.parse(stdout);
      if (!Array.isArray(vectors) || vectors.length !== candidates.length) throw new Error('Invalid output');
      return candidates.map((entry, i) => ({ speaker: entry.speaker, vector: unitVector(vectors[i]) }));
    } catch {
      signal?.throwIfAborted();
      throw new VoiceProfileError('Local speaker matching could not read the voice sample. Check your Sherpa-ONNX setup.');
    }
  }

  async function enroll(wavPath, durationMs, signal) {
    if (enrollmentActive) throw new VoiceProfileError('A voice enrollment is already running.');
    if (!python || !model || !path.isAbsolute(python) || !path.isAbsolute(model)) throw new VoiceProfileError(SETUP_ERROR);
    if (durationMs > 30000) throw new VoiceProfileError('Choose a clean recording of only your voice, up to 30 seconds.');
    enrollmentActive = true;
    const revision = ++profileRevision;
    const temporary = `${profilePath}.${randomUUID()}.tmp`;
    try {
      const turns = await diarize(wavPath, durationMs, { env, signal });
      if (new Set(turns.map(turn => turn.speaker)).size !== 1) {
        throw new VoiceProfileError('The sample should contain only your voice without overlapping speech.');
      }
      const candidates = exclusiveSpeakerRanges(turns);
      if (candidates.length !== 1) throw new VoiceProfileError('Include at least four seconds of clear speech in your sample.');
      const [candidate] = await extract(wavPath, candidates, signal);
      if (!candidate.vector) throw new VoiceProfileError('Could not extract a stable voice profile from the sample.');
      const modelSha256 = await fingerprintModel(model);
      await fs.mkdir(path.dirname(profilePath), { recursive: true, mode: 0o700 });
      await fs.writeFile(temporary, JSON.stringify({ modelSha256, embedding: candidate.vector }), { mode: 0o600, flag: 'wx' });
      signal?.throwIfAborted();
      await mutateProfile(async () => {
        if (revision !== profileRevision) throw new VoiceProfileError('Voice enrollment was cleared before it finished.');
        await fs.rename(temporary, profilePath);
      });
    } finally {
      enrollmentActive = false;
      await fs.rm(temporary, { force: true });
    }
  }

  async function identify(wavPath, turns, signal) {
    const revision = profileRevision;
    const profile = await loadProfile();
    if (!profile || !python || !model || !path.isAbsolute(python) || !path.isAbsolute(model)) return null;
    const candidates = exclusiveSpeakerRanges(turns);
    if (!candidates.length || candidates.length > MAX_SPEAKERS) return null;
    try {
      if (await fingerprintModel(model) !== profile.modelSha256) return null;
      const measured = await extract(wavPath, candidates, signal);
      if (revision !== profileRevision) return null;
      return matchOwnSpeaker(profile.vector, measured, minSimilarity, minMargin);
    } catch {
      signal?.throwIfAborted();
      return null;
    }
  }

  async function clear() {
    ++profileRevision;
    await mutateProfile(() => fs.rm(profilePath, { force: true }));
  }

  return { enroll, identify, clear, status: async () => ({ enrolled: Boolean(await loadProfile()) }) };
}

module.exports = { VoiceProfileError, createLocalVoiceProfile, exclusiveSpeakerRanges, matchOwnSpeaker, unitVector };
