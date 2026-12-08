const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const test = require('node:test');
const { detectAudioContainer, transcribeAudioAttachment } = require('../chat-audio-attachment');

function wave(seconds = 1) {
  const size = 32000 * seconds;
  const output = Buffer.alloc(44 + size);
  output.write('RIFF', 0);
  output.writeUInt32LE(output.length - 8, 4);
  output.write('WAVEfmt ', 8);
  output.writeUInt32LE(16, 16);
  output.writeUInt16LE(1, 20);
  output.writeUInt16LE(1, 22);
  output.writeUInt32LE(16000, 24);
  output.writeUInt32LE(32000, 28);
  output.writeUInt16LE(2, 32);
  output.writeUInt16LE(16, 34);
  output.write('data', 36);
  output.writeUInt32LE(size, 40);
  return output;
}

function m4a() {
  const buffer = Buffer.alloc(16);
  buffer.writeUInt32BE(buffer.length);
  buffer.write('ftypM4A ', 4);
  return buffer;
}

function fakeDecoder({ additionalStreams = [], decodedSeconds = 1 } = {}) {
  const calls = [];
  const execute = async (binary, args, options) => {
    calls.push({ args, options });
    if (binary === 'test-probe') {
      return {
        stdout: JSON.stringify({
          streams: [{ codec_type: 'audio', codec_name: 'aac' }, ...additionalStreams],
          format: { duration: 1 },
        }),
      };
    }
    await fs.writeFile(args.at(-1), wave(decodedSeconds));
    return { stdout: '' };
  };
  return { calls, execute, env: { MANA_FFPROBE_PATH: 'test-probe', MANA_FFMPEG_PATH: 'test-decode' } };
}

test('attachment signatures recognize supported containers before launching a decoder', async () => {
  assert.equal(detectAudioContainer(wave()), 'wav');
  assert.equal(detectAudioContainer(Buffer.from([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0])), 'mp3');
  assert.equal(detectAudioContainer(m4a()), 'm4a');
  assert.equal(detectAudioContainer(Buffer.from('not media')), null);
  await assert.rejects(transcribeAudioAttachment({ buffer: wave(), filename: 'fake.mp3' }, {
    execute: () => assert.fail('unexpected decoder'),
    runWhisper: () => assert.fail('unexpected transcription'),
  }), /contents do not match/);
});

test('attachment decoding uses local input flags and consumes only sanitized PCM in Whisper', async () => {
  const { calls, execute, env } = fakeDecoder();
  let wavPath;
  const result = await transcribeAudioAttachment({ buffer: m4a(), filename: 'clip.m4a' }, {
    execute,
    env,
    runWhisper: async (input, { signal }) => {
      wavPath = input;
      assert.ok(signal instanceof AbortSignal);
      assert.deepEqual(await fs.readFile(input), wave());
      assert.equal(path.basename(input), 'transcription.wav');
      return { text: 'hello', segments: [
        { text: 'hello', startMs: 500, endMs: 1050 },
        { text: 'outside the recording', startMs: 1100, endMs: 1300 },
      ] };
    },
  });
  assert.deepEqual(result, { text: 'hello', segments: [{ text: 'hello', startMs: 500, endMs: 1000 }] });
  for (const { args, options } of calls) {
    assert.deepEqual(args.slice(args.indexOf('-protocol_whitelist'), args.indexOf('-i')), [
      '-protocol_whitelist', 'file', '-f', 'mov', '-enable_drefs', '0', '-use_absolute_path', '0',
    ]);
    assert.ok(options.timeout > 0);
  }
  assert.equal(calls.length, 2);
  await assert.rejects(fs.stat(path.dirname(wavPath)), { code: 'ENOENT' });
});

test('authorized audio preview retains only normalized PCM after temporary files are cleaned', async () => {
  const { execute, env } = fakeDecoder();
  let wavPath;
  const result = await transcribeAudioAttachment({ buffer: m4a(), filename: 'clip.m4a' }, {
    execute, env, includePreview: true,
    runWhisper: async input => {
      wavPath = input;
      return { text: 'hello', segments: [{ text: 'hello', startMs: 0, endMs: 500 }] };
    },
  });
  assert.deepEqual(result.previewBuffer, wave());
  await assert.rejects(fs.stat(path.dirname(wavPath)), { code: 'ENOENT' });
});

test('attachments reject video streams and decoded audio exceeding its advertised duration', async () => {
  for (const [config, expected] of [
    [{ additionalStreams: [{ codec_type: 'video' }] }, /audio-only/],
    [{ decodedSeconds: 121 }, /2 minutes or shorter/],
  ]) {
    const { calls, execute, env } = fakeDecoder(config);
    await assert.rejects(transcribeAudioAttachment({ buffer: m4a(), filename: 'clip.m4a' }, {
      execute, env, runWhisper: () => assert.fail('invalid media must not reach Whisper'),
    }), expected);
    const inputPath = calls[0].args[calls[0].args.indexOf('-i') + 1];
    await assert.rejects(fs.stat(path.dirname(inputPath)), { code: 'ENOENT' });
  }
});

test('a failed local transcription cleans staged audio', async () => {
  const { calls, execute, env } = fakeDecoder();
  await assert.rejects(transcribeAudioAttachment({ buffer: m4a(), filename: 'clip.m4a' }, {
    execute, env, runWhisper: async () => {
      throw new Error('synthetic Whisper failure');
    },
  }), /Local Whisper could not transcribe/);
  const inputPath = calls[0].args[calls[0].args.indexOf('-i') + 1];
  await assert.rejects(fs.stat(path.dirname(inputPath)), { code: 'ENOENT' });
});
