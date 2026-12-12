const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const { promisify } = require('node:util');

const runFile = promisify(execFile);
const MAX_TURNS = 512;
const MIN_SPEAKER_COVERAGE = 0.6;
const MAX_OTHER_SPEAKER_COVERAGE = 0.15;
const SETUP_ERROR = 'Speaker labels need the local Sherpa-ONNX diarization executable and both local speaker models. See the local speaker labels setup guide.';

class DiarizationError extends Error {}

function parseSpeakerTurns(stdout, durationMs) {
  const turns = [];
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^([0-9]+\.[0-9]{3}) -- ([0-9]+\.[0-9]{3}) speaker_([0-9]+)$/.exec(line.trim());
    if (!match) continue;
    const startMs = Math.round(Number(match[1]) * 1000);
    const endMs = Math.min(Math.round(Number(match[2]) * 1000), durationMs);
    const cluster = Number(match[3]);
    if (!Number.isSafeInteger(cluster) || !Number.isSafeInteger(startMs) || endMs <= startMs) continue;
    if (turns.length === MAX_TURNS) throw new DiarizationError('Too many speaker changes to label this recording.');
    turns.push({ startMs, endMs, cluster });
  }
  turns.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs || a.cluster - b.cluster);
  const labels = new Map();
  return turns.map(({ cluster, ...turn }) => {
    if (!labels.has(cluster)) labels.set(cluster, labels.size + 1);
    return { ...turn, speaker: labels.get(cluster) };
  });
}

// Whisper timestamps cover whole transcript segments. Only label a segment
// when one speaker clearly covers it. Merge repeated spans for a single
// speaker before scoring so overlapping detector windows count only once.
function labelTranscriptSegments(segments, turns) {
  return segments.map(segment => {
    const coveredBySpeaker = new Map();
    for (const turn of turns) {
      const startMs = Math.max(turn.startMs, segment.startMs);
      const endMs = Math.min(turn.endMs, segment.endMs);
      if (endMs <= startMs) continue;
      const coverage = coveredBySpeaker.get(turn.speaker) || { total: 0, endMs: segment.startMs };
      coverage.total += Math.max(0, endMs - Math.max(startMs, coverage.endMs));
      coverage.endMs = Math.max(endMs, coverage.endMs);
      coveredBySpeaker.set(turn.speaker, coverage);
    }
    const [best, other] = [...coveredBySpeaker].sort((a, b) => b[1].total - a[1].total);
    const duration = segment.endMs - segment.startMs;
    if (best && best[1].total >= MIN_SPEAKER_COVERAGE * duration &&
        (!other || other[1].total <= MAX_OTHER_SPEAKER_COVERAGE * duration)) {
      return { ...segment, speaker: best[0] };
    }
    return segment;
  });
}

async function diarizeAttachmentAudio(wavPath, durationMs, { env = process.env, signal, execute = runFile } = {}) {
  const paths = [env.MANA_DIARIZATION_BIN, env.MANA_DIARIZATION_SEGMENTATION_MODEL, env.MANA_DIARIZATION_EMBEDDING_MODEL];
  if (!paths.every(value => typeof value === 'string' && path.isAbsolute(value))) {
    throw new DiarizationError(SETUP_ERROR);
  }
  const [bin, segmentationModel, embeddingModel] = paths;
  signal?.throwIfAborted();
  try {
    const inputs = await Promise.all(paths.map(input => fs.stat(input)));
    if (!inputs.every(input => input.isFile() && input.size > 0)) throw new Error('Invalid local model or executable');
  } catch {
    signal?.throwIfAborted();
    throw new DiarizationError(SETUP_ERROR);
  }

  try {
    const { stdout } = await execute(bin, [
      `--segmentation.pyannote-model=${segmentationModel}`,
      `--embedding.model=${embeddingModel}`,
      '--segmentation.provider=cpu', '--embedding.provider=cpu',
      '--segmentation.num-threads=1', '--embedding.num-threads=1',
      wavPath,
    ], { signal, timeout: 120000, maxBuffer: 128 * 1024, killSignal: 'SIGKILL', windowsHide: true });
    signal?.throwIfAborted();
    if (!/^Started\r?$/m.test(stdout)) throw new Error('Unexpected speaker diarization output');
    return parseSpeakerTurns(stdout, durationMs);
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof DiarizationError) throw error;
    throw new DiarizationError('Local speaker diarization failed. Check the speaker models, or turn off speaker labels and try again.');
  }
}

function renderSpeakerTranscript(text, segments) {
  const collapseWhitespace = value => value.replace(/\s+/g, ' ').trim();
  if (collapseWhitespace(segments.map(segment => segment.text).join(' ')) !== collapseWhitespace(text) ||
      !segments.some(segment => segment.speaker)) return text;
  return segments.map(segment =>
    segment.speaker === 'You' ? `You: ${segment.text}`
      : segment.speaker ? `Speaker ${segment.speaker}: ${segment.text}` : segment.text
  ).join('\n');
}

module.exports = { DiarizationError, diarizeAttachmentAudio, labelTranscriptSegments, parseSpeakerTurns, renderSpeakerTranscript };
