const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { promisify } = require('node:util');

const run = promisify(execFile);

function packet(request) {
  const json = Buffer.from(JSON.stringify(request));
  const length = Buffer.alloc(4);
  length.writeUInt32LE(json.length);
  return Buffer.concat([length, json]);
}

async function smoke(executable, scratch) {
  const png = join(scratch, 'sprite.png');
  // A single RGBA pixel [40, 100, 220, 128], generated for this test.
  writeFileSync(png, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGPQSLnTAAAECQHpK1Tj8AAAAABJRU5ErkJggg==', 'base64'));
  const live2d = join(scratch, 'avatar.model3.json');
  writeFileSync(live2d, '{}');

  const open = { type: 'open', version: 1, width: 1, height: 1, framing: 'bust' };
  const input = Buffer.concat([
    packet({ type: 'hello', version: 1 }),
    packet({ ...open, format: 'live2d', modelPath: live2d, cubismCorePath: null }),
    packet({ ...open, format: 'sprite', modelPath: png, cubismCorePath: null }),
    packet({ type: 'close' }),
  ]);

  const env = {};
  if (process.platform === 'win32' && process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  const result = run(executable, [], { cwd: scratch, env, encoding: 'buffer', timeout: 10000, killSignal: 'SIGKILL', windowsHide: true });
  result.child.stdin.on('error', () => {}); // A failed process may close the pipe before exit.
  result.child.stdin.end(input);

  const { stdout } = await result;
  let offset = 0;
  function reply() {
    assert.ok(offset + 4 <= stdout.length, 'Missing Sylphira response header');
    const length = stdout.readUInt32LE(offset);
    offset += 4;
    assert.ok(length > 0 && length <= 8192 && offset + length <= stdout.length, 'Invalid Sylphira response length');
    const header = JSON.parse(stdout.toString('utf8', offset, offset + length));
    offset += length;
    assert.equal(header.version, 1);
    assert.ok(Number.isInteger(header.bytes) && header.bytes >= 0 && offset + header.bytes <= stdout.length);
    const frame = stdout.subarray(offset, offset + header.bytes);
    offset += header.bytes;
    return { header, frame };
  }

  const hello = reply().header;
  assert.ok(hello.ok && hello.bytes === 0 && hello.formats.includes('live2d') && hello.formats.includes('sprite'));
  const missingCore = reply().header;
  assert.equal(missingCore.ok, false);
  assert.equal(missingCore.error, 'cubism_core_unconfigured');
  assert.equal(missingCore.bytes, 0);
  const { header, frame } = reply();
  assert.ok(header.ok && header.width === 1 && header.height === 1);
  assert.deepEqual([...frame], [110, 50, 20, 128], 'Expected premultiplied BGRA pixels');
  const closed = reply().header;
  assert.ok(closed.ok && closed.bytes === 0);
  assert.equal(offset, stdout.length);
  console.log('Bundled Sylphira passed its Live2D handshake, missing Core check, and PNG frame test.');
}

const executable = resolve(process.argv[2]);
const scratch = mkdtempSync(join(tmpdir(), 'mana-sylphira-smoke-'));
smoke(executable, scratch).catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => rmSync(scratch, { recursive: true, force: true }));
