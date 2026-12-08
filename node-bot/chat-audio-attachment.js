const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { DiarizationError, diarizeAttachmentAudio, labelTranscriptSegments } = require('./audio-diarization');

const MAX_AUDIO_BYTES = 16 * 1024 * 1024;
const MAX_AUDIO_SECONDS = 120;
const PCM_RATE = 16000;
const PCM_BYTES_PER_SECOND = PCM_RATE * 2;
const FORMATS = { wav: 'wav', mp3: 'mp3', m4a: 'mov' };
const runFile = promisify(execFile);

class AudioAttachmentError extends Error {}

function detectAudioContainer(buffer) {
  if (!Buffer.isBuffer(buffer)) return null;
  if (buffer.length >= 12) {
    const tag = buffer.toString('ascii', 0, 4);
    if (['RIFF', 'RIFX', 'RF64'].includes(tag) && buffer.toString('ascii', 8, 12) === 'WAVE') return 'wav';
    if (buffer.toString('ascii', 4, 8) === 'ftyp') {
      const boxSize = buffer.readUInt32BE(0);
      if (boxSize >= 16 && boxSize <= buffer.length) return 'm4a';
    }
  }
  if (buffer.length >= 10 && buffer.toString('ascii', 0, 3) === 'ID3' &&
      [2, 3, 4].includes(buffer[3]) && buffer.subarray(6, 10).every(byte => byte < 128)) return 'mp3';
  // MPEG frame sync, valid version, Layer III, valid bitrate and sample-rate fields.
  if (buffer.length >= 4 && buffer[0] === 255 && (buffer[1] & 224) === 224 &&
      (buffer[1] & 24) !== 8 && (buffer[1] & 6) === 2 &&
      (buffer[2] & 240) !== 240 && (buffer[2] & 12) !== 12) return 'mp3';
  return null;
}

function pcmDataLength(buffer) {
  if (detectAudioContainer(buffer) !== 'wav' || buffer.toString('ascii', 0, 4) !== 'RIFF') {
    throw new AudioAttachmentError('Could not decode the audio attachment.');
  }
  let validFormat = false;
  for (let offset = 12; offset + 8 <= buffer.length;) {
    const type = buffer.toString('ascii', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const start = offset + 8;
    if (start + size > buffer.length) break;
    if (type === 'fmt ' && size >= 16) {
      validFormat = buffer.readUInt16LE(start) === 1 &&
        buffer.readUInt16LE(start + 2) === 1 &&
        buffer.readUInt32LE(start + 4) === PCM_RATE &&
        buffer.readUInt16LE(start + 14) === 16;
    }
    if (type === 'data' && validFormat && size > 0 && size % 2 === 0) return size;
    offset = start + size + (size % 2);
  }
  throw new AudioAttachmentError('Could not decode the audio attachment.');
}

async function convertToPcm(buffer, extension, directory, env, signal, execute) {
  const input = path.join(directory, `input.${extension}`);
  const output = path.join(directory, 'transcription.wav');
  await fs.writeFile(input, buffer, { mode: 0o600, signal });
  const inputFlags = [
    '-protocol_whitelist', 'file',
    '-f', FORMATS[extension],
    // M4A requires a seekable file. Disable all external data references in
    // the MOV/MP4 demuxer so it can only read the approved staged input.
    ...(extension === 'm4a' ? ['-enable_drefs', '0', '-use_absolute_path', '0'] : []),
    '-i', input,
  ];
  const execOptions = { signal, timeout: 15000, maxBuffer: 65536, killSignal: 'SIGKILL', windowsHide: true };
  const ffmpeg = env.MANA_FFMPEG_PATH || 'ffmpeg';
  const ffprobe = env.MANA_FFPROBE_PATH || 'ffprobe';
  try {
    const { stdout } = await execute(ffprobe, [
      '-v', 'error', '-max_alloc', '67108864', ...inputFlags,
      '-show_entries', 'format=duration:stream=codec_type,codec_name,duration:stream_disposition=attached_pic',
      '-of', 'json',
    ], execOptions);
    const probe = JSON.parse(stdout);
    const streams = probe.streams || [];
    const audio = streams.filter(stream => stream.codec_type === 'audio');
    if (audio.length !== 1 || streams.some(stream => stream.codec_type !== 'audio' &&
      !(stream.codec_type === 'video' && stream.disposition?.attached_pic === 1))) {
      throw new AudioAttachmentError('Attach an audio-only WAV, MP3, or M4A file.');
    }
    if ((extension === 'mp3' && audio[0].codec_name !== 'mp3') ||
        (extension === 'm4a' && !['aac', 'alac'].includes(audio[0].codec_name))) {
      throw new AudioAttachmentError('The audio codec does not match the attachment format.');
    }
    if ([probe.format?.duration, audio[0].duration].some(duration => Number(duration) > MAX_AUDIO_SECONDS)) {
      throw new AudioAttachmentError('Audio attachments must be 2 minutes or shorter.');
    }
    await execute(ffmpeg, [
      '-nostdin', '-v', 'error', '-xerror', '-max_alloc', '67108864',
      ...inputFlags, '-map', '0:a:0', '-vn', '-sn', '-dn', '-threads', '1',
      '-ac', '1', '-ar', String(PCM_RATE), '-c:a', 'pcm_s16le', '-f', 'wav',
      // Decode at most a second beyond the limit, then reject instead of
      // passing a silently truncated recording to Whisper.
      '-t', String(MAX_AUDIO_SECONDS + 1),
      '-fs', String((MAX_AUDIO_SECONDS + 1) * PCM_BYTES_PER_SECOND + 65536),
      output,
    ], execOptions);
    const pcmBuffer = await fs.readFile(output, { signal });
    const dataLength = pcmDataLength(pcmBuffer);
    if (dataLength > MAX_AUDIO_SECONDS * PCM_BYTES_PER_SECOND) {
      throw new AudioAttachmentError('Audio attachments must be 2 minutes or shorter.');
    }
    return { wavPath: output, pcmBuffer, durationMs: Math.ceil(dataLength * 1000 / PCM_BYTES_PER_SECOND) };
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof AudioAttachmentError) throw error;
    if (error?.code === 'ENOENT') {
      throw new AudioAttachmentError('Audio attachments need local FFmpeg and FFprobe. Install them and try again.');
    }
    throw new AudioAttachmentError('Could not decode the audio attachment. Check the file format and try again.');
  }
}

async function withAudioAttachmentPcm({ buffer, filename }, { signal, env = process.env, execute = runFile } = {}, usePcm) {
  if (!Buffer.isBuffer(buffer) || !buffer.length || buffer.length > MAX_AUDIO_BYTES) {
    throw new AudioAttachmentError('Audio attachments must be nonempty and no larger than 16 MB each.');
  }
  const extension = path.extname(filename).slice(1).toLowerCase();
  if (!Object.hasOwn(FORMATS, extension) || detectAudioContainer(buffer) !== extension) {
    throw new AudioAttachmentError('The audio contents do not match the file extension.');
  }
  signal?.throwIfAborted();
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mana-chat-audio-'));
  try {
    const pcm = await convertToPcm(buffer, extension, directory, env, signal, execute);
    return await usePcm(pcm);
  } finally {
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 3 });
  }
}

async function transcribeAudioAttachment(file, {
  runWhisper, signal, env = process.env, execute = runFile, includePreview = false,
  labelAudioSpeakers = false, runDiarization = diarizeAttachmentAudio, identifySpeaker,
} = {}) {
  if (typeof runWhisper !== 'function') {
    throw new AudioAttachmentError('Local Whisper is required for audio attachments.');
  }
  return withAudioAttachmentPcm(file, { signal, env, execute }, async ({ wavPath, pcmBuffer, durationMs }) => {
    const deadline = AbortSignal.timeout(120000);
    const whisperSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    let transcript;
    try {
      transcript = await runWhisper(wavPath, { signal: whisperSignal });
      whisperSignal.throwIfAborted();
    } catch (error) {
      signal?.throwIfAborted();
      if (deadline.aborted) throw new AudioAttachmentError('Local Whisper timed out while transcribing the audio attachment.');
      if (error?.code === 'WHISPER_ATTACHMENT_UNAVAILABLE') {
        throw new AudioAttachmentError('Audio attachments need local Whisper and a Whisper model. Set them up and try again.');
      }
      throw new AudioAttachmentError('Local Whisper could not transcribe the audio attachment. Check your speech setup and try again.');
    }
    const rawText = typeof transcript === 'string' ? transcript : transcript?.text;
    const text = typeof rawText === 'string' ? rawText.trim() : '';
    if (!text) throw new AudioAttachmentError('Local Whisper found no speech in the audio attachment.');
    if (text.length > 12000) throw new AudioAttachmentError('The audio transcript is too large for a chat attachment.');
    let segments = Array.isArray(transcript?.segments) ? transcript.segments.filter(segment =>
      typeof segment?.text === 'string' && segment.text.trim() &&
      Number.isSafeInteger(segment.startMs) && Number.isSafeInteger(segment.endMs) &&
      segment.startMs >= 0 && segment.startMs < segment.endMs && segment.startMs < durationMs
    ).map(segment => ({
      text: segment.text.trim(),
      startMs: segment.startMs,
      endMs: Math.min(segment.endMs, durationMs),
    })) : [];
    if (labelAudioSpeakers) {
      try {
        const turns = await runDiarization(wavPath, durationMs, { env, signal });
        signal?.throwIfAborted();
        segments = labelTranscriptSegments(segments, turns);
        const ownSpeaker = await identifySpeaker?.(wavPath, turns, signal);
        if (ownSpeaker !== null && ownSpeaker !== undefined) {
          segments = segments.map(segment => segment.speaker === ownSpeaker ? { ...segment, speaker: 'You' } : segment);
        }
      } catch (error) {
        signal?.throwIfAborted();
        throw new AudioAttachmentError(error instanceof DiarizationError
          ? error.message
          : 'Local speaker diarization failed. Check the speaker models, or turn off speaker labels and try again.');
      }
    }
    return { text, segments, ...(includePreview && segments.length ? { previewBuffer: pcmBuffer } : {}) };
  });
}

module.exports = { AudioAttachmentError, MAX_AUDIO_BYTES, detectAudioContainer, transcribeAudioAttachment, withAudioAttachmentPcm };
