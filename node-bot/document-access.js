const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const MAX_BYTES = 64 * 1024 * 1024;
const GRANT_TTL_MS = 5 * 60 * 1000;
const MAX_REQUESTS = 16;
const fingerprint = stat => [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');

class DocumentApprovalError extends Error {
  constructor(message = 'Document approval is required. Review the attachment and try sending again.') {
    super(message);
  }
}

function createDocumentAccess({ approvalGate, fileSystem = fs, now = Date.now } = {}) {
  const requests = new Map();
  const byKey = new Map();

  function forget(record) {
    requests.delete(record.nonce);
    if (byKey.get(record.key) === record) byKey.delete(record.key);
  }

  approvalGate.registerExecutor('document-read', async ({ nonce } = {}) => {
    const record = requests.get(nonce);
    if (!record || record.approved) throw new Error('Document approval is no longer pending');
    const canonical = await fileSystem.realpath(record.filePath);
    const stat = await fileSystem.stat(canonical);
    if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error('Document must be a file no larger than 64MB');
    record.approved = { canonical, identity: fingerprint(stat), size: stat.size, expires: now() + GRANT_TTL_MS };
    return { ok: true, fileName: path.basename(canonical), purpose: record.purpose };
  });

  function scopeFor(filePath, { sessionId = '', purpose = 'chat' } = {}) {
    if (typeof filePath !== 'string' || !filePath.trim() || filePath.length > 32768 || filePath.includes('\0')) {
      throw new Error('A valid document path is required');
    }
    if (typeof sessionId !== 'string' || sessionId.length > 256 || typeof purpose !== 'string') {
      throw new Error('Invalid document approval scope');
    }
    const normalized = path.resolve(filePath.trim());
    return { filePath: normalized, sessionId, purpose, key: JSON.stringify([sessionId, purpose, normalized]) };
  }

  function pruneRequests() {
    const pending = new Set(approvalGate.listPending().map(entry => entry.id));
    for (const record of requests.values()) {
      if (record.reading) continue;
      if (record.approved ? record.approved.expires <= now() : record.requestId && !pending.has(record.requestId)) {
        forget(record);
      }
    }
  }

  function requestAccess(scope) {
    const existing = byKey.get(scope.key);
    if (existing) return existing.pendingResult;
    if (requests.size >= MAX_REQUESTS) throw new DocumentApprovalError('Too many pending document approvals.');
    const record = { nonce: randomUUID(), ...scope };
    requests.set(record.nonce, record);
    byKey.set(scope.key, record);
    record.pendingResult = (async () => {
      try {
        const result = await approvalGate.requestApproval('document-read', {
          summary: `Read document for ${scope.purpose}: ${scope.filePath}`,
          payload: { nonce: record.nonce },
          forceReview: true,
          details: { filePath: scope.filePath, sessionId: scope.sessionId, purpose: scope.purpose },
        });
        record.requestId = result.requestId;
        if (result.status !== 'pending') forget(record);
        return result;
      } catch (error) {
        forget(record);
        throw error;
      }
    })();
    return record.pendingResult;
  }

  async function readGrant(grant, signal) {
    // Validate the opened file, not just its name, so replacing an approved
    // path or symlink cannot redirect the grant to different content.
    signal?.throwIfAborted();
    const handle = await fileSystem.open(grant.canonical, 'r');
    let buffer;
    try {
      if (fingerprint(await handle.stat()) !== grant.identity) throw new Error('Document changed; approval is required again');
      buffer = Buffer.alloc(grant.size);
      let offset = 0;
      while (offset < buffer.length) {
        signal?.throwIfAborted();
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
        if (!bytesRead) throw new Error('Document changed while reading');
        offset += bytesRead;
      }
      if (fingerprint(await handle.stat()) !== grant.identity) throw new Error('Document changed while reading');
      signal?.throwIfAborted();
      return { status: 'approved', buffer, filename: path.basename(grant.canonical), sourceLabel: grant.canonical };
    } catch (error) {
      buffer?.fill(0);
      throw error;
    } finally {
      await handle.close();
    }
  }

  async function authorize(filePath, options) {
    const scope = scopeFor(filePath, options);
    pruneRequests();
    const record = byKey.get(scope.key);
    if (record?.approved && !record.reading) {
      forget(record);
      return readGrant(record.approved);
    }
    return requestAccess(scope);
  }

  async function isCurrentFile(record) {
    try {
      const canonical = await fileSystem.realpath(record.filePath);
      return canonical === record.approved.canonical &&
        fingerprint(await fileSystem.stat(canonical)) === record.approved.identity;
    } catch {
      return false;
    }
  }

  async function preflight(filePaths, options) {
    const scopes = filePaths.map(filePath => scopeFor(filePath, options));
    pruneRequests();
    const requestIds = new Set();
    for (const scope of scopes) {
      const record = byKey.get(scope.key);
      if (record?.approved) {
        if (await isCurrentFile(record) && byKey.get(scope.key) === record) continue;
        if (!record.reading) forget(record);
      }
      const result = await requestAccess(scope);
      if (result.status !== 'pending' || !result.requestId) throw new DocumentApprovalError();
      requestIds.add(result.requestId);
    }
    return { status: requestIds.size ? 'pending' : 'approved', requestIds: [...requestIds] };
  }

  function claimApproved(filePaths, options) {
    const scopes = filePaths.map(filePath => scopeFor(filePath, options));
    pruneRequests();
    const records = [...new Set(scopes.map(scope => byKey.get(scope.key)))];
    if (records.some(record => !record?.approved || record.reading)) throw new DocumentApprovalError();
    if (records.reduce((size, record) => size + record.approved.size, 0) > MAX_BYTES) {
      throw new DocumentApprovalError('Documents must total no more than 64 MB per message.');
    }
    for (const record of records) record.reading = true;
    return records;
  }

  async function readApproved(filePaths, options, prepare) {
    const records = claimApproved(filePaths, options);
    try {
      const files = [];
      // Leave the other grants intact if an attachment is replaced after
      // preflight. Every grant is spent only when the whole batch can be read.
      for (const record of records) {
        try {
          if (!await isCurrentFile(record)) throw new DocumentApprovalError();
          const file = await readGrant(record.approved);
          if (!await isCurrentFile(record)) throw new DocumentApprovalError();
          files.push(file);
        } catch {
          forget(record);
          throw new DocumentApprovalError();
        }
      }
      // If local preparation fails, release the reservation for a retry
      // without spending any of the approvals for unchanged attachments.
      const prepared = prepare ? await prepare(files) : files;
      for (const record of records) forget(record);
      return prepared;
    } finally {
      for (const record of records) record.reading = false;
    }
  }

  // A background run checks and reserves the same grants as a chat turn,
  // then consumes one file at a time. Unopened files still expire and are
  // released when the run ends, without reading or spending their approval.
  async function reserveApproved(filePaths, options) {
    const records = claimApproved(filePaths, options);
    const releaseRecords = () => {
      for (const record of records) record.reading = false;
    };
    try {
      for (const record of records) {
        if (record.approved.expires <= now() || !await isCurrentFile(record)) {
          forget(record);
          throw new DocumentApprovalError();
        }
      }
    } catch (error) {
      releaseRecords();
      throw error;
    }

    let cursor = 0;
    let reading = false;
    let released = false;
    return {
      async readNext(signal) {
        signal?.throwIfAborted();
        if (released || reading) throw new DocumentApprovalError();
        const record = records[cursor];
        if (!record) return null;
        reading = true;
        let file;
        try {
          if (record.approved.expires <= now() || !await isCurrentFile(record)) throw new DocumentApprovalError();
          signal?.throwIfAborted();
          if (released || record.approved.expires <= now()) throw new DocumentApprovalError();
          file = await readGrant(record.approved, signal);
          if (!await isCurrentFile(record)) throw new DocumentApprovalError();
          signal?.throwIfAborted();
          if (released) throw new DocumentApprovalError();
          forget(record);
          cursor++;
          return file;
        } catch (error) {
          file?.buffer.fill(0);
          if (signal?.aborted || released) throw error;
          forget(record);
          throw new DocumentApprovalError();
        } finally {
          reading = false;
          if (released) releaseRecords();
        }
      },
      release() {
        if (released) return;
        released = true;
        if (!reading) releaseRecords();
      },
    };
  }

  return { authorize, preflight, readApproved, reserveApproved };
}

module.exports = { createDocumentAccess, DocumentApprovalError };
