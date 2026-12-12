const { createHash } = require('node:crypto');
const { chmodSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');

const { MANA_SYLPHIRA_BINARY: source, MANA_SYLPHIRA_SHA256: expected, MANA_SYLPHIRA_LICENSE_DIR: licenses } = process.env;
if (!source || !/^[a-f0-9]{64}$/i.test(expected ?? '')) {
  throw new Error('Set MANA_SYLPHIRA_BINARY and its matching MANA_SYLPHIRA_SHA256.');
}

const bytes = readFileSync(source);
if (createHash('sha256').update(bytes).digest('hex') !== expected.toLowerCase()) {
  throw new Error('The Sylphira binary does not match MANA_SYLPHIRA_SHA256.');
}

const destination = process.argv[2];
mkdirSync(destination, { recursive: true });
const executable = join(destination, process.platform === 'win32' ? 'sylphira-embed.exe' : 'sylphira-embed');
// Bundle the verified bytes and preserve execute access for users of system-installed resources.
writeFileSync(executable, bytes, { mode: 0o755 });
chmodSync(executable, 0o755);
if (licenses) {
  for (const name of ['LICENSE-APACHE', 'LICENSE-MIT']) {
    copyFileSync(join(licenses, name), join(destination, name));
  }
}
