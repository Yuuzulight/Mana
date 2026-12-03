// Google Drive REST v3 provider for cloud-sync-plugin (#559).
const crypto = require("node:crypto");
const { sanitizeErrorMessage } = require("../secret-store");

const DRIVE_API_BASE = "https://www.googleapis.com/drive/v3";
const DRIVE_UPLOAD_BASE = "https://www.googleapis.com/upload/drive/v3";
const OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
const FOLDER_MIME_TYPE = "application/vnd.google-apps.folder";
const WORKSPACE_EXPORT_MIMES = Object.freeze({
  "application/vnd.google-apps.document": "text/plain",
  "application/vnd.google-apps.spreadsheet": "text/csv",
  "application/vnd.google-apps.presentation": "text/plain",
});

function requireAccessToken(creds) {
  const token = String(creds?.accessToken || creds?.token || "").trim();
  if (!token) {
    throw new Error("Google Drive accessToken is required");
  }
  return token;
}

function escapeDriveQueryValue(val) {
  return String(val || "").replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

function splitCleanPath(rawPath) {
  const str = String(rawPath || "").trim().replace(/\\/g, "/");
  if (str.includes("\0")) {
    throw new Error("Invalid Google Drive path");
  }
  const segments = str.split("/").filter(Boolean);
  for (const seg of segments) {
    if (seg === "." || seg === "..") {
      throw new Error("Path traversal segments are not allowed");
    }
  }
  return segments;
}

function assertSafeId(rawId) {
  const id = String(rawId || "").trim();
  if (!id || !/^[a-zA-Z0-9._-]+$/.test(id)) {
    throw new Error("Invalid Google Drive file or folder ID");
  }
  return id;
}

async function driveJsonRequest(accessToken, url, { method = "GET", headers = {}, body = undefined, fetchImpl = globalThis.fetch } = {}) {
  if (typeof fetchImpl !== "function") {
    throw new Error("fetch implementation is unavailable");
  }
  const res = await fetchImpl(url, {
    method,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      ...headers,
    },
    ...(body !== undefined ? { body } : {}),
  });

  if (res.status === 204) return {};
  const text = await res.text();
  let parsed = {};
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { raw: text };
    }
  }
  if (!res.ok) {
    const msg = parsed?.error?.message || parsed?.error_description || parsed?.message || `Google Drive API HTTP ${res.status}`;
    const err = new Error(sanitizeErrorMessage(msg) || `Google Drive API HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return parsed;
}

async function findChildByName(accessToken, parentId, name, { folderOnly = false, fetchImpl = globalThis.fetch } = {}) {
  const clauses = [
    `name = '${escapeDriveQueryValue(name)}'`,
    `'${escapeDriveQueryValue(parentId)}' in parents`,
    "trashed = false",
  ];
  if (folderOnly) {
    clauses.push(`mimeType = '${FOLDER_MIME_TYPE}'`);
  }
  const q = clauses.join(" and ");
  const url = `${DRIVE_API_BASE}/files?q=${encodeURIComponent(q)}&fields=files(id,name,mimeType,size,modifiedTime,parents)&pageSize=10&supportsAllDrives=true&includeItemsFromAllDrives=true`;
  const data = await driveJsonRequest(accessToken, url, { fetchImpl });
  return Array.isArray(data.files) && data.files.length > 0 ? data.files[0] : null;
}

async function createFolder(accessToken, parentId, name, fetchImpl = globalThis.fetch) {
  const url = `${DRIVE_API_BASE}/files?fields=id,name,mimeType&supportsAllDrives=true`;
  return driveJsonRequest(accessToken, url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name,
      mimeType: FOLDER_MIME_TYPE,
      parents: [parentId],
    }),
    fetchImpl,
  });
}

async function resolveFolderPath(accessToken, folderPath, { createMissing = false, fetchImpl = globalThis.fetch } = {}) {
  const segments = splitCleanPath(folderPath);
  if (segments.length === 0 || (segments.length === 1 && segments[0] === "root")) {
    return "root";
  }
  let currentId = "root";
  for (const segment of segments) {
    const found = await findChildByName(accessToken, currentId, segment, { folderOnly: true, fetchImpl });
    if (found) {
      currentId = found.id;
    } else if (createMissing) {
      const created = await createFolder(accessToken, currentId, segment, fetchImpl);
      currentId = created.id;
    } else {
      throw new Error(`Google Drive folder not found: ${segment}`);
    }
  }
  return currentId;
}

async function resolveFileTarget(accessToken, fileIdOrPath, options = {}, fetchImpl = globalThis.fetch) {
  if (options.fileId) {
    const safeId = assertSafeId(options.fileId);
    const metaUrl = `${DRIVE_API_BASE}/files/${encodeURIComponent(safeId)}?fields=id,name,mimeType,size,modifiedTime&supportsAllDrives=true`;
    return driveJsonRequest(accessToken, metaUrl, { fetchImpl });
  }

  const raw = String(fileIdOrPath || "").trim();
  if (!raw || raw === "/") {
    throw new Error("Google Drive file ID or path is required");
  }

  if (raw.includes("/") || raw.includes("\\")) {
    const segments = splitCleanPath(raw);
    const fileName = segments.pop();
    const parentId = segments.length > 0 ? await resolveFolderPath(accessToken, segments.join("/"), { fetchImpl }) : "root";
    const found = await findChildByName(accessToken, parentId, fileName, { fetchImpl });
    if (!found) {
      throw new Error(`Google Drive file not found: ${raw}`);
    }
    return found;
  }

  // Single segment without slashes: try direct file ID first, then fall back to root name lookup on 404.
  try {
    const safeId = assertSafeId(raw);
    const metaUrl = `${DRIVE_API_BASE}/files/${encodeURIComponent(safeId)}?fields=id,name,mimeType,size,modifiedTime&supportsAllDrives=true`;
    return await driveJsonRequest(accessToken, metaUrl, { fetchImpl });
  } catch (err) {
    if (err.status && err.status !== 404) throw err;
    const found = await findChildByName(accessToken, "root", raw, { fetchImpl });
    if (!found) {
      throw new Error(`Google Drive file not found: ${raw}`);
    }
    return found;
  }
}

async function verify(creds, fetchImpl = globalThis.fetch) {
  const accessToken = requireAccessToken(creds);
  const data = await driveJsonRequest(accessToken, `${DRIVE_API_BASE}/about?fields=user`, { fetchImpl });
  const user = data?.user || {};
  const account = user.displayName || user.emailAddress || user.permissionId || "Google Drive user";
  return {
    account: String(account),
    email: user.emailAddress || null,
    displayName: user.displayName || null,
    photoLink: user.photoLink || null,
  };
}

async function refreshToken(creds, fetchImpl = globalThis.fetch) {
  if (typeof fetchImpl !== "function") {
    throw new Error("fetch implementation is unavailable");
  }
  const refresh = String(creds?.refreshToken || "").trim();
  const clientId = String(creds?.clientId || "").trim();
  const clientSecret = String(creds?.clientSecret || "").trim();
  if (!refresh) {
    throw new Error("Google Drive refreshToken is required");
  }
  if (!clientId) {
    throw new Error("Google Drive clientId is required to refresh token");
  }

  const params = new URLSearchParams({
    client_id: clientId,
    refresh_token: refresh,
    grant_type: "refresh_token",
  });
  if (clientSecret) {
    params.set("client_secret", clientSecret);
  }

  const res = await fetchImpl(OAUTH_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: params.toString(),
  });

  let parsed = {};
  try {
    parsed = await res.json();
  } catch {
    parsed = {};
  }
  if (!res.ok || !parsed.access_token) {
    const msg = parsed?.error_description || parsed?.error || `Google OAuth refresh HTTP ${res.status}`;
    const err = new Error(sanitizeErrorMessage(msg) || "Google OAuth refresh failed");
    err.status = res.status;
    throw err;
  }

  const expiresIn = parsed.expires_in != null ? Number(parsed.expires_in) : null;
  return {
    accessToken: parsed.access_token,
    refreshToken: parsed.refresh_token || refresh,
    expiresIn,
    expiresAt: expiresIn ? Date.now() + expiresIn * 1000 : null,
    tokenType: parsed.token_type || "Bearer",
    scope: parsed.scope || creds?.scope || null,
  };
}

async function listFiles(creds, folderPath = "/", options = {}, fetchImpl = globalThis.fetch) {
  const accessToken = requireAccessToken(creds);
  const parentId = options.folderId
    ? assertSafeId(options.folderId)
    : await resolveFolderPath(accessToken, folderPath, { fetchImpl });

  const q = `'${escapeDriveQueryValue(parentId)}' in parents and trashed = false`;
  const pageSize = Math.max(1, Math.min(1000, Number(options.pageSize || options.limit) || 100));
  const params = new URLSearchParams({
    q,
    fields: "files(id,name,mimeType,size,modifiedTime,parents),nextPageToken",
    pageSize: String(pageSize),
    supportsAllDrives: "true",
    includeItemsFromAllDrives: "true",
  });
  if (options.pageToken) {
    params.set("pageToken", String(options.pageToken));
  }

  const data = await driveJsonRequest(accessToken, `${DRIVE_API_BASE}/files?${params.toString()}`, { fetchImpl });
  const files = (Array.isArray(data.files) ? data.files : []).map((f) => ({
    id: f.id,
    name: f.name,
    mimeType: f.mimeType || null,
    isFolder: f.mimeType === FOLDER_MIME_TYPE,
    size: f.size != null ? Number(f.size) : null,
    modifiedTime: f.modifiedTime || null,
  }));

  return {
    provider: "google-drive",
    folder: folderPath || "/",
    folderId: parentId,
    files,
    nextPageToken: data.nextPageToken || null,
  };
}

async function readFile(creds, fileIdOrPath, options = {}, fetchImpl = globalThis.fetch) {
  const accessToken = requireAccessToken(creds);
  if (typeof fetchImpl !== "function") {
    throw new Error("fetch implementation is unavailable");
  }

  const meta = await resolveFileTarget(accessToken, fileIdOrPath, options, fetchImpl);
  const safeId = assertSafeId(meta.id);
  const isWorkspaceDoc = String(meta.mimeType || "").startsWith("application/vnd.google-apps.");
  const exportMime = options.exportMimeType || WORKSPACE_EXPORT_MIMES[meta.mimeType] || "text/plain";
  const downloadUrl = isWorkspaceDoc
    ? `${DRIVE_API_BASE}/files/${encodeURIComponent(safeId)}/export?mimeType=${encodeURIComponent(exportMime)}`
    : `${DRIVE_API_BASE}/files/${encodeURIComponent(safeId)}?alt=media&supportsAllDrives=true`;

  const res = await fetchImpl(downloadUrl, {
    method: "GET",
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    const err = new Error(sanitizeErrorMessage(errText) || `Google Drive download HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }

  const content = await res.text();
  return {
    provider: "google-drive",
    id: meta.id,
    name: meta.name,
    mimeType: isWorkspaceDoc ? exportMime : meta.mimeType || null,
    size: meta.size != null ? Number(meta.size) : Buffer.byteLength(content, "utf8"),
    modifiedTime: meta.modifiedTime || null,
    content,
  };
}

function buildMultipartRelatedBody(metadata, content, contentType, boundary) {
  const bodyText = typeof content === "string" ? content : Buffer.isBuffer(content) ? content.toString("utf8") : String(content ?? "");
  return [
    `--${boundary}`,
    "Content-Type: application/json; charset=UTF-8",
    "",
    JSON.stringify(metadata),
    `--${boundary}`,
    `Content-Type: ${contentType}`,
    "",
    bodyText,
    `--${boundary}--`,
    "",
  ].join("\r\n");
}

async function writeFile(creds, filePath, content, options = {}, fetchImpl = globalThis.fetch) {
  const accessToken = requireAccessToken(creds);
  const segments = splitCleanPath(filePath);
  if (segments.length === 0) {
    throw new Error("Google Drive filePath is required");
  }
  const fileName = segments.pop();
  const parentId = options.folderId
    ? assertSafeId(options.folderId)
    : segments.length > 0
      ? await resolveFolderPath(accessToken, segments.join("/"), {
          createMissing: options.createFolders !== false,
          fetchImpl,
        })
      : "root";

  let existingId = options.fileId ? assertSafeId(options.fileId) : null;
  if (!existingId && options.overwrite !== false) {
    const existing = await findChildByName(accessToken, parentId, fileName, { fetchImpl });
    if (existing && existing.mimeType !== FOLDER_MIME_TYPE) {
      existingId = existing.id;
    }
  }

  const mimeType = String(options.mimeType || options.contentType || "text/plain; charset=utf-8");
  const boundary = `mana_drive_${crypto.randomBytes(8).toString("hex")}`;
  const metadata = existingId
    ? { name: fileName, mimeType }
    : { name: fileName, mimeType, parents: [parentId] };

  const uploadUrl = existingId
    ? `${DRIVE_UPLOAD_BASE}/files/${encodeURIComponent(existingId)}?uploadType=multipart&fields=id,name,mimeType,size,modifiedTime&supportsAllDrives=true`
    : `${DRIVE_UPLOAD_BASE}/files?uploadType=multipart&fields=id,name,mimeType,size,modifiedTime&supportsAllDrives=true`;

  const body = buildMultipartRelatedBody(metadata, content, mimeType, boundary);
  const saved = await driveJsonRequest(accessToken, uploadUrl, {
    method: existingId ? "PATCH" : "POST",
    headers: {
      "Content-Type": `multipart/related; boundary=${boundary}`,
    },
    body,
    fetchImpl,
  });

  return {
    provider: "google-drive",
    id: saved.id || existingId || null,
    name: saved.name || fileName,
    path: `/${[...segments, fileName].join("/")}`,
    mimeType: saved.mimeType || mimeType,
    size: saved.size != null ? Number(saved.size) : Buffer.byteLength(String(content ?? ""), "utf8"),
    modifiedTime: saved.modifiedTime || null,
    updated: Boolean(existingId),
  };
}

async function deleteFile(creds, fileIdOrPath, options = {}, fetchImpl = globalThis.fetch) {
  const accessToken = requireAccessToken(creds);
  const meta = await resolveFileTarget(accessToken, fileIdOrPath, options, fetchImpl);
  const safeId = assertSafeId(meta.id);

  if (options.trash === true) {
    await driveJsonRequest(accessToken, `${DRIVE_API_BASE}/files/${encodeURIComponent(safeId)}?supportsAllDrives=true`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ trashed: true }),
      fetchImpl,
    });
  } else {
    await driveJsonRequest(accessToken, `${DRIVE_API_BASE}/files/${encodeURIComponent(safeId)}?supportsAllDrives=true`, {
      method: "DELETE",
      fetchImpl,
    });
  }

  return {
    ok: true,
    provider: "google-drive",
    id: safeId,
    name: meta.name || null,
    path: fileIdOrPath,
  };
}

module.exports = {
  DRIVE_API_BASE,
  DRIVE_UPLOAD_BASE,
  OAUTH_TOKEN_URL,
  verify,
  refreshToken,
  listFiles,
  readFile,
  writeFile,
  deleteFile,
};
