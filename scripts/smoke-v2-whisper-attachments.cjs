const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { randomUUID, createHash } = require('node:crypto');
const { once } = require('node:events');
const { readFileSync } = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const fixture = path.join(__dirname, 'fixtures', 'windows-smoke-speech.flac');
const fixtureSha256 = 'b83e9588731962e44b3fd213787092d1fd00509fbfa6b701d4177b0027e45a69';
const modelName = 'mana-ci-loopback-chat';
const reply = 'Received the transcript from local Whisper.';

function containsFixtureSpeech(text) {
  return /\bblue lantern\b/i.test(text) && /\bwooden bridge\b/i.test(text) && /\briver is calm\b/i.test(text);
}

async function smoke({ backendUrl, token, ffmpeg, directory }) {
  assert.match(backendUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert(token, 'Expected an ephemeral smoke admin token.');
  assert.equal(createHash('sha256').update(readFileSync(fixture)).digest('hex'), fixtureSha256);
  const encoders = { wav: 'pcm_s16le', mp3: 'libmp3lame', m4a: 'aac' };
  const prompts = [];
  let completionError;

  // Whisper runs in the packaged backend. This local fake supplies only the
  // chat completion, so no separate LLM weights or cloud service are needed.
  const completion = http.createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
      res.writeHead(404).end();
      return;
    }
    try {
      let body = '';
      for await (const chunk of req) body += chunk;
      const { model, messages } = JSON.parse(body);
      assert.equal(model, modelName);
      assert.equal(req.headers.authorization, undefined);
      const prompt = messages.findLast(message => message.role === 'user')?.content;
      assert.equal(typeof prompt, 'string');
      prompts.push(prompt);
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        choices: [{ message: { content: `${reply} [[attachment:A1]]` } }],
      }));
    } catch (error) {
      completionError = error;
      res.writeHead(500).end();
    }
  });

  const post = async (route, body, timeoutMs = 10000) => {
    const response = await fetch(`${backendUrl}${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'http://tauri.localhost', 'x-admin-token': token },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const content = await response.text();
    assert.equal(response.status, 200, `${route} returned ${response.status}: ${content}`);
    return content;
  };

  const listening = once(completion, 'listening');
  completion.listen(0, '127.0.0.1');
  await listening;
  try {
    await post('/models/brain-provider', {
      type: 'openai_compatible',
      baseUrl: `http://127.0.0.1:${completion.address().port}/v1`,
      model: modelName,
      apiKey: null,
    });

    for (const [extension, encoder] of Object.entries(encoders)) {
      const filename = `synthetic-speech.${extension}`;
      const file = path.join(directory, filename);
      execFileSync(ffmpeg, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-i', fixture,
        '-map', '0:a:0', '-c:a', encoder, file], { timeout: 20000, windowsHide: true });
      const request = { documents: [file], sessionId: randomUUID() };
      const preflight = async () => JSON.parse(await post('/documents/preflight', request));
      const before = prompts.length;
      const pending = await preflight();
      assert.equal(pending.status, 'pending', `${filename} requires explicit approval`);
      assert.equal(pending.requestIds.length, 1);
      await post(`/approvals/${encodeURIComponent(pending.requestIds[0])}/decide`, { decision: 'allow-once' });
      assert.deepEqual(await preflight(), { status: 'approved', requestIds: [] });
      assert.equal(prompts.length, before, 'Preflight must not generate a reply.');

      const stream = await post('/reply/stream', {
        ...request,
        requireDocumentApproval: true,
        source: 'typed',
        thinkLevel: 'off',
        text: 'What did the attached recording say?',
      }, 150000);
      if (completionError) throw completionError;
      const finals = stream.trim().split('\n').map(JSON.parse).filter(event => event.type === 'final');
      assert.equal(finals.length, 1, `${filename} emitted one final event`);
      const [final] = finals;
      assert.equal(final.error, undefined, `${filename}: ${final.error || ''}`);
      assert.equal(final.reply, `${reply} [Attachment 1]`);
      assert.equal(prompts.length, before + 1, `${filename} generated one chat reply`);
      assert(prompts.at(-1).includes(`[Transcript from attached audio "${filename}"]`));
      assert(containsFixtureSpeech(prompts.at(-1)), `${filename} did not produce the expected English transcript.`);
      const [citation] = final.attachmentCitations;
      assert.equal(citation.kind, 'audio');
      assert.equal(citation.filename, filename);
      assert(citation.startMs >= 0 && citation.endMs > citation.startMs, 'Expected actual Whisper time offsets.');
      console.log(`${extension.toUpperCase()} passed attachment approval, local Whisper inference, and timed citation.`);
    }
  } finally {
    completion.close();
  }
}

smoke({
  backendUrl: process.env.MANA_SMOKE_BACKEND_URL,
  token: process.env.ADMIN_TOKEN,
  ffmpeg: process.env.MANA_FFMPEG_PATH,
  directory: process.env.MANA_SMOKE_AUDIO_DIR,
}).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
