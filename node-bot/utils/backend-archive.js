const fs = require("node:fs");
const path = require("node:path");
const { createGunzip } = require("node:zlib");
const { pipeline } = require("node:stream/promises");

const MAX_EXPANDED_BYTES = 3 * 1024 ** 3;
const MAX_ENTRIES = 10000;

function safeParts(name) {
  const parts = name.replace(/\/$/, "").split("/");
  if (parts.some((part) => !part || part === "." || part === ".." ||
    /[\\:\x00-\x1f]/.test(part) || /[ .]$/.test(part) ||
    /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part))) {
    throw new Error(`Unsafe archive path: ${name}`);
  }
  return parts;
}

// Extract only into a private staging directory. Symlinks are written last;
// versioned Unix library aliases may reference only siblings in this archive.
async function extractBackendArchive(archive, destination, { prefix } = {}) {
  const resolvedDestination = path.resolve(destination);
  const destinationPrefix = resolvedDestination.endsWith(path.sep)
    ? resolvedDestination
    : `${resolvedDestination}${path.sep}`;
  const entries = new Map();
  let size = 0;
  let count = 0;

  function resolveInside(relative) {
    const resolved = path.resolve(resolvedDestination, relative);
    if (!resolved.startsWith(destinationPrefix)) {
      throw new Error(`Unsafe archive path: ${relative}`);
    }
    return resolved;
  }

  function register(name, kind) {
    const key = name.normalize("NFC").toLowerCase();
    const existing = entries.get(key);
    if (existing && (existing.name !== name || kind !== "directory" || existing.kind !== kind)) {
      throw new Error(`Conflicting archive entry: ${name}`);
    }
    if (!existing) {
      entries.set(key, { name, kind });
      if (kind === "directory") {
        const dir = resolveInside(name);
        try {
          fs.mkdirSync(dir, { mode: 0o700 });
        } catch (error) {
          // A second verified archive (e.g. CUDA runtime) may share directories.
          if (error.code !== "EEXIST" || !fs.lstatSync(dir).isDirectory()) throw error;
        }
      }
    }
    return entries.get(key);
  }

  async function extract(name, kind, bytes, mode, openStream, linkname) {
    if (++count > MAX_ENTRIES) throw new Error("Too many archive entries");
    const parts = safeParts(name);
    if (prefix && parts.shift() !== prefix) throw new Error(`Unexpected archive root: ${name}`);
    if (!parts.length && kind === "directory") return;
    if (!parts.length || !["directory", "file", "symlink"].includes(kind)) {
      throw new Error(`Unsupported archive entry: ${name}`);
    }
    if (!Number.isSafeInteger(bytes) || bytes < 0 || (size += bytes) > MAX_EXPANDED_BYTES) {
      throw new Error("Archive exceeds extraction size limit");
    }
    for (let i = 1; i < parts.length; i++) register(parts.slice(0, i).join("/"), "directory");
    const relative = parts.join("/");
    const entry = register(relative, kind);
    if (kind === "file") {
      const file = resolveInside(relative);
      await pipeline(await openStream(), fs.createWriteStream(file, {
        flags: "wx", mode: mode & 0o111 ? 0o700 : 0o600, flush: true,
      }));
      if (fs.statSync(file).size !== bytes) throw new Error(`Wrong extracted size for ${name}`);
    }
    if (kind === "symlink") {
      const target = safeParts(linkname);
      const library = /^(?:lib|ggml)[\w.-]+(?:\.dylib|\.so(?:\.\d+)*)$/;
      if (target.length !== 1 || !library.test(target[0]) || !library.test(parts.at(-1))) {
        throw new Error(`Unsafe archive link: ${name}`);
      }
      entry.target = target[0];
    }
  }

  fs.mkdirSync(resolvedDestination, { recursive: true, mode: 0o700 });
  if (archive.endsWith(".zip")) {
    const yauzl = require("yauzl");
    const zip = await yauzl.openPromise(archive, { strictFileNames: true });
    try {
      for await (const entry of zip.eachEntry()) {
        const mode = entry.externalFileAttributes >>> 16;
        const type = mode & 0o170000;
        const kind = type === 0 || type === 0o100000 || type === 0o040000
          ? entry.fileName.endsWith("/") ? "directory" : "file"
          : "unsupported";
        await extract(entry.fileName, kind, entry.uncompressedSize, mode, () => zip.openReadStreamPromise(entry));
      }
    } finally {
      zip.close();
    }
  } else if (archive.endsWith(".tar.gz")) {
    const tar = require("tar-stream").extract();
    tar.on("entry", (header, stream, next) => {
      extract(header.name, header.type, header.size, header.mode, () => stream, header.linkname)
        .then(() => { stream.resume(); next(); }, next);
    });
    await pipeline(fs.createReadStream(archive), createGunzip(), tar);
  } else {
    throw new Error(`Unsupported archive format: ${archive}`);
  }

  for (const entry of entries.values()) {
    if (entry.kind !== "symlink") continue;
    const seen = new Set([entry.name]);
    let current = entry;
    while (current?.kind === "symlink") {
      const target = path.posix.join(path.posix.dirname(current.name), current.target);
      if (seen.has(target)) throw new Error(`Cyclic archive link: ${entry.name}`);
      seen.add(target);
      current = entries.get(target.toLowerCase());
      if (current?.name !== target) throw new Error(`Missing archive link target: ${target}`);
    }
    if (current.kind !== "file") throw new Error(`Invalid archive link target: ${entry.name}`);
    fs.symlinkSync(entry.target, resolveInside(entry.name));
  }
}

module.exports = { extractBackendArchive };
