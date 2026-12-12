const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { diarizeAttachmentAudio, labelTranscriptSegments, parseSpeakerTurns, renderSpeakerTranscript } = require('../audio-diarization');

test('labels recurring speakers by first appearance and rejects unknown CLI output', () => {
  const turns = parseSpeakerTurns([
    '0.000 -- 1.000 speaker_03',
    '2.000 -- 3.000 speaker_09',
    '4.000 -- 5.200 speaker_03',
    '6.000 -- 7.000 speaker_00',
    '1.000 -- 1.000 speaker_04',
    'invalid speaker_00',
  ].join('\n'), 5000);
  assert.deepEqual(turns, [
    { startMs: 0, endMs: 1000, speaker: 1 },
    { startMs: 2000, endMs: 3000, speaker: 2 },
    { startMs: 4000, endMs: 5000, speaker: 1 },
  ]);
});

test('speaker attribution merges overlapping windows and abstains on mixed or short evidence', () => {
  const speech = [
    { startMs: 0, endMs: 1000, text: 'Hello.' },
    { startMs: 1000, endMs: 2000, text: 'Crowded.' },
    { startMs: 2000, endMs: 3000, text: 'Brief sound.' },
  ];
  const turns = [
    { startMs: 0, endMs: 450, speaker: 1 },
    { startMs: 350, endMs: 800, speaker: 1 },
    { startMs: 1100, endMs: 2000, speaker: 1 },
    { startMs: 1500, endMs: 2000, speaker: 2 },
    { startMs: 2400, endMs: 2550, speaker: 2 },
    { startMs: 2500, endMs: 2600, speaker: 2 },
  ];
  const attributed = labelTranscriptSegments(speech, turns);
  assert.deepEqual(attributed, [{ ...speech[0], speaker: 1 }, speech[1], speech[2]]);
  assert.equal(renderSpeakerTranscript('Hello. Crowded. Brief sound.', attributed), 'Speaker 1: Hello.\nCrowded.\nBrief sound.');
  assert.equal(renderSpeakerTranscript('Hello. Crowded. Brief sound. Keep this too.', attributed),
    'Hello. Crowded. Brief sound. Keep this too.');
});

test('the opt-in diarization adapter uses only the configured absolute local CPU command and file paths', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mana-diarization-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const [bin, segmentationModel, embeddingModel, wavPath] = ['sherpa', 'seg.onnx', 'embed.onnx', 'input.wav']
    .map(name => path.join(directory, name));
  await Promise.all([bin, segmentationModel, embeddingModel, wavPath].map(file => fs.writeFile(file, 'test')));
  const env = {
    MANA_DIARIZATION_BIN: bin,
    MANA_DIARIZATION_SEGMENTATION_MODEL: segmentationModel,
    MANA_DIARIZATION_EMBEDDING_MODEL: embeddingModel,
  };
  const signal = new AbortController().signal;
  const segments = await diarizeAttachmentAudio(wavPath, 1000, {
    env, signal,
    execute: async (command, args, options) => {
      assert.equal(command, bin);
      assert.deepEqual(args, [
        `--segmentation.pyannote-model=${segmentationModel}`,
        `--embedding.model=${embeddingModel}`,
        '--segmentation.provider=cpu', '--embedding.provider=cpu',
        '--segmentation.num-threads=1', '--embedding.num-threads=1', wavPath,
      ]);
      assert.equal(options.signal, signal);
      assert.equal(options.timeout, 120000);
      return { stdout: 'Config\nStarted\n0.030 -- 0.900 speaker_02\n' };
    },
  });
  assert.deepEqual(segments, [{ startMs: 30, endMs: 900, speaker: 1 }]);
  await assert.rejects(diarizeAttachmentAudio(wavPath, 1000, { env: { ...env, MANA_DIARIZATION_BIN: 'relative' } }), /local Sherpa-ONNX/);
});
