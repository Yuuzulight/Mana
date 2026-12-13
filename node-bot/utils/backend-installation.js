const defaultFs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

function atomicWrite(file, content, fs = defaultFs) {
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const fd = fs.openSync(temp, "wx", 0o600);
    try {
      fs.writeFileSync(fd, content);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temp, file);
    syncDirectory(path.dirname(file), fs);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

// Some filesystems do not support directory fsync. A failed durability
// flush is reported without undoing an already-visible rename.
function syncDirectory(dir, fs = defaultFs) {
  if (process.platform === "win32") return;
  try {
    const fd = fs.openSync(dir, "r");
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    if (!["EINVAL", "ENOTSUP", "EBADF"].includes(error.code)) {
      console.warn(`Could not sync backend directory ${dir}: ${error.message}`);
    }
  }
}

// Each server owns its private staging directory. A backend killed mid-install
// leaves the previous activation intact. The next attempt reaps dead staging.
function makeStaging(dir, fs = defaultFs) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const name of fs.readdirSync(dir)) {
    const pid = Number(/^\.install-(\d+)-[a-zA-Z0-9]{6}$/.exec(name)?.[1]);
    if (!pid) continue;
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error.code === "ESRCH") fs.rmSync(path.join(dir, name), { recursive: true, force: true });
    }
  }
  return fs.mkdtempSync(path.join(dir, `.install-${process.pid}-`));
}

// Only the short synchronous publish/activation section holds this lock.
function withActivationLock(dir, fs, activate) {
  const { lockSync } = require("proper-lockfile");
  let release;
  try {
    release = lockSync(dir, { fs, stale: 30000 });
  } catch (error) {
    if (error.code === "ELOCKED") error.code = "busy";
    throw error;
  }
  try {
    return activate();
  } finally {
    release();
  }
}

module.exports = { atomicWrite, makeStaging, syncDirectory, withActivationLock };
