"use strict";

const { createHash } = require("node:crypto");

// High bit separates stable ID pointers from content-addressed chunks.
// Only the pointer participates in logical updates, including deletion.
const HEAD = 1n << 63n;
const LIMIT = 32768;
const digest = data => createHash("sha256").update(data).digest();
const pointer = id => HEAD | digest("mana:summary:v1:" + id).readBigUInt64BE();
const chunk = (token, index) =>
  digest("mana:body:v1:" + token + ":" + index).readBigUInt64BE() & (HEAD - 1n);

function check(condition) {
  if (!condition) throw new Error("Invalid or incomplete Elysia summary");
}

function decodeBody(rows, address, token, limit) {
  function read(index) {
    const value = rows.get(chunk(token, index));
    check(value !== undefined);
    return value;
  }
  const length = Number(read(0));
  check(length > 0 && length <= limit);
  const bytes = Buffer.alloc(Math.ceil((32 + length) / 8) * 8);
  for (let offset = 0; offset < bytes.length; offset += 8) {
    bytes.writeBigUInt64BE(read(1 + offset / 8), offset);
  }
  const body = bytes.subarray(32, 32 + length);
  check(bytes.readBigUInt64BE() === token && digest(body).equals(bytes.subarray(0, 32)));
  const record = JSON.parse(body.toString("utf8"));
  check(typeof record?.id === "string" && pointer(record.id) === address);
  return record;
}

function decode(rows, address, token) {
  const record = decodeBody(rows, address, token, LIMIT);
  check(typeof record.createdAt === "string" && typeof record.summary === "string" &&
    typeof record.source === "string" && typeof record.chatId === "string" &&
    typeof record.title === "string" && ["phone-to-pc", "pc-to-phone"].includes(record.direction));
  return record;
}

function lookup(rows, id) {
  const address = pointer(id);
  if (!rows.has(address)) return null;
  const record = decode(rows, address, rows.get(address));
  check(record.id === id);
  return record;
}

function* publication(rows, record, limit = LIMIT) {
  const body = Buffer.from(JSON.stringify(record));
  check(body.length <= limit);
  const hash = digest(body);
  const token = hash.readBigUInt64BE();
  const bytes = Buffer.alloc(Math.ceil((32 + body.length) / 8) * 8);
  hash.copy(bytes);
  body.copy(bytes, 32);
  const words = [BigInt(body.length)];
  for (let offset = 0; offset < bytes.length; offset += 8) {
    words.push(bytes.readBigUInt64BE(offset));
  }
  const staged = new Map();
  for (const [index, word] of words.entries()) {
    const address = chunk(token, index);
    check(!staged.has(address));
    if (rows.has(address)) check(rows.get(address) === word);
    else staged.set(address, word);
  }
  yield* staged;
  yield [pointer(record.id), token];
}

async function publish(peer, rows, record) {
  for (const [address, word] of publication(rows, record)) await peer.put(address, word);
  return record;
}

// One owner per directory. Serialize whole record operations and peer sessions,
// not just CLI calls, so duplicate checks and pointer publication stay ordered.
function summaryRecords(peer) {
  let tail = Promise.resolve();
  let pending = 0;
  let closed = false;
  function enqueue(fn) {
    if (closed || pending >= 32) return Promise.reject(new Error("Summary store unavailable"));
    pending++;
    const result = tail.then(() => {
      if (!peer) throw new Error("Invalid Elysia summary configuration");
      return fn();
    }).finally(() => { pending--; });
    tail = result.catch(() => {});
    return result;
  }
  const snapshot = async () => new Map(await peer.scan());
  return {
    get: id => enqueue(async () => lookup(await snapshot(), id)),
    list: prefix => enqueue(async () => {
      const rows = await snapshot();
      const records = [];
      for (const [address, token] of rows) {
        if (address < HEAD) continue;
        const record = decode(rows, address, token);
        if (record.id.startsWith(prefix)) records.push(record);
      }
      return records.sort((a, b) => a.createdAt.localeCompare(b.createdAt) ||
        a.id.localeCompare(b.id));
    }),
    put: (record, replace) => enqueue(async () => {
      const rows = await snapshot();
      const existing = lookup(rows, record.id);
      if (existing && !replace) return existing;
      return publish(peer, rows, record);
    }),
    delete: id => enqueue(async () => {
      lookup(await snapshot(), id);
      await peer.delete(pointer(id));
    }),
    serveOnce: (...args) => enqueue(() => peer.serveOnce(...args)),
    sync: address => enqueue(() => peer.sync(address)),
    async close() {
      closed = true;
      await tail;
      await peer?.close();
    },
  };
}

module.exports = { summaryRecords, publication, decodeBody, decode, pointer, HEAD };
