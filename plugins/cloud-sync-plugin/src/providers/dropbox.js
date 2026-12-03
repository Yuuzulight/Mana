// Dropbox API v2 provider for cloud-sync-plugin (#559).
const path = require("node:path");
const { sanitizeErrorMessage } = require("../secret-store");

const DROPBOX_API_BASE = "https://api.dropboxapi.com/2";
const DROPBOX_CONTENT_BASE = "https://content.dropboxapi.com/2";
const DROPBOX_OAUTH_TOKEN_URL = "https://api.dropboxapi.com/oauth2/token";

function requireAccessToken(creds) {
  const token = String(creds?.accessToken || creds?.token || "").trim();
  if (!token) {
    throw new Error("Dropbox accessToken is required");
  }
  return token;
}

function normalizeDropboxPath(rawPath, { allowEmpty = false } = {}) {
  const str = String(rawPath || "").trim().replace(/\\/g, "/");
  if (str.includes("\0")) {
    throw new Error("Invalid Dropbox path");
  }
  if (!str || str === "/") {
    if (allowEmpty) return "";
    throw new Error("Dropbox file path is required");
  }
  if (str.startsWith("id:") || str.startsWith("rev:")) {
    if (!/^(id|rev):[a-zA-Z0-9_-]+$/.test(str)) {
      throw new Error("Invalid Dropbox identifier");
    }
    return str;
  }
  const segments = str.split("/").filter(Boolean);
  for (const seg of segments) {
    if (seg === "." || seg === "..") {
      throw new Error("Path traversal segments are not allowed");
    }
  }
  return `/${segments.join("/")}`;
}

function encodeDropboxApiArg(obj) {
  return JSON.stringify(obj).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

async function dropboxRpcRequest(accessToken, endpointPath, body = null, fetchImpl = globalThis.fetch) {
  if (typeof fetchImpl !== "function") {
    throw new Error("fetch implementation is unavailable");
  }
  const headers = { Authorization: `Bearer ${accessToken}` };
  const init = { method: "POST", headers };
  if (body !== null) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }

  const res = await fetchImpl(`${DROPBOX_API_BASE}${endpointPath}`, init);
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
    const msg = parsed?.error_summary || parsed?.error?.message || parsed?.raw || `Dropbox API HTTP ${res.status}`;
    const err = new Error(sanitizeErrorMessage(msg) || `Dropbox API HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return parsed;
}

async function verify(creds, fetchImpl = globalThis.fetch) {
  const accessToken = requireAccessToken(creds);
  const data = await dropboxRpcRequest(accessToken, "/users/get_current_account", null, fetchImpl);
  const account = data?.name?.display_name || data?.email || data?.account_id || "Dropbox user";
  return {
    account: String(account),
    accountId: data?.account_id || null,
    email: data?.email || null,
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
    throw new Error("Dropbox refreshToken is required");
  }
  if (!clientId) {
    throw new Error("Dropbox clientId is required to refresh token");
  }

  const params = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refresh,
    client_id: clientId,
  });
  if (clientSecret) {
    params.set("client_secret", clientSecret);
  }

  const res = await fetchImpl(DROPBOX_OAUTH_TOKEN_URL, {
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
    const msg = parsed?.error_description || parsed?.error || `Dropbox OAuth refresh HTTP ${res.status}`;
    const err = new Error(sanitizeErrorMessage(msg) || "Dropbox OAuth refresh failed");
    err.status = res.status;
    throw err;
  }

  const expiresIn = parsed.expires_in != null ? Number(parsed.expires_in) : null;
  return {
    accessToken: parsed.access_token,
    refreshToken: parsed.refresh_token || refresh,
    expiresIn,
    expiresAt: expiresIn ? Date.now() + expiresIn * 1000 : null,
    tokenType: parsed.token_type || "bearer",
  };
}

async function listFiles(creds, folderPath = "", options = {}, fetchImpl = globalThis.fetch) {
  const accessToken = requireAccessToken(creds);
  const dbxPath = normalizeDropboxPath(folderPath, { allowEmpty: true });

  let data;
  if (options.cursor) {
    data = await dropboxRpcRequest(
      accessToken,
      "/files/list_folder/continue",
      { cursor: String(options.cursor) },
      fetchImpl,
    );
  } else {
    const payload = {
      path: dbxPath,
      recursive: Boolean(options.recursive),
    };
    if (options.limit != null) {
      payload.limit = Math.max(1, Math.min(2000, Number(options.limit) || 100));
    }
    data = await dropboxRpcRequest(accessToken, "/files/list_folder", payload, fetchImpl);
  }

  const files = (Array.isArray(data.entries) ? data.entries : []).map((entry) => ({
    id: entry.id || entry.path_lower || null,
    name: entry.name,
    path: entry.path_display || entry.path_lower || null,
    isFolder: entry[".tag"] === "folder",
    size: entry.size != null ? Number(entry.size) : null,
    modifiedTime: entry.server_modified || entry.client_modified || null,
  }));

  return {
    provider: "dropbox",
    folder: dbxPath || "/",
    files,
    cursor: data.cursor || null,
    hasMore: Boolean(data.has_more),
  };
}

async function readFile(creds, fileIdOrPath, _options = {}, fetchImpl = globalThis.fetch) {
  const accessToken = requireAccessToken(creds);
  if (typeof fetchImpl !== "function") {
    throw new Error("fetch implementation is unavailable");
  }
  const targetPath = normalizeDropboxPath(fileIdOrPath);

  const res = await fetchImpl(`${DROPBOX_CONTENT_BASE}/files/download`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Dropbox-API-Arg": encodeDropboxApiArg({ path: targetPath }),
    },
  });

  const content = await res.text();
  if (!res.ok) {
    let parsed = {};
    try {
      parsed = JSON.parse(content);
    } catch {
      parsed = {};
    }
    const msg = parsed?.error_summary || content || `Dropbox download HTTP ${res.status}`;
    const err = new Error(sanitizeErrorMessage(msg) || `Dropbox download HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }

  let meta = {};
  const resultHeader = res.headers?.get?.("dropbox-api-result");
  if (resultHeader) {
    try {
      meta = JSON.parse(resultHeader);
    } catch {
      meta = {};
    }
  }

  return {
    provider: "dropbox",
    id: meta.id || null,
    name: meta.name || path.posix.basename(targetPath),
    path: meta.path_display || targetPath,
    size: meta.size != null ? Number(meta.size) : Buffer.byteLength(content, "utf8"),
    modifiedTime: meta.server_modified || null,
    content,
  };
}

async function writeFile(creds, filePath, content, options = {}, fetchImpl = globalThis.fetch) {
  const accessToken = requireAccessToken(creds);
  if (typeof fetchImpl !== "function") {
    throw new Error("fetch implementation is unavailable");
  }
  const targetPath = normalizeDropboxPath(filePath);
  const body = typeof content === "string" || Buffer.isBuffer(content) ? content : String(content ?? "");
  const arg = {
    path: targetPath,
    mode: options.mode || "overwrite",
    autorename: Boolean(options.autorename),
    mute: Boolean(options.mute),
  };

  const res = await fetchImpl(`${DROPBOX_CONTENT_BASE}/files/upload`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/octet-stream",
      "Dropbox-API-Arg": encodeDropboxApiArg(arg),
    },
    body,
  });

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
    const msg = parsed?.error_summary || parsed?.raw || `Dropbox upload HTTP ${res.status}`;
    const err = new Error(sanitizeErrorMessage(msg) || `Dropbox upload HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }

  return {
    provider: "dropbox",
    id: parsed.id || null,
    name: parsed.name || path.posix.basename(targetPath),
    path: parsed.path_display || targetPath,
    size: parsed.size != null ? Number(parsed.size) : Buffer.byteLength(body, "utf8"),
    modifiedTime: parsed.server_modified || null,
  };
}

async function deleteFile(creds, fileIdOrPath, _options = {}, fetchImpl = globalThis.fetch) {
  const accessToken = requireAccessToken(creds);
  const targetPath = normalizeDropboxPath(fileIdOrPath);
  const data = await dropboxRpcRequest(accessToken, "/files/delete_v2", { path: targetPath }, fetchImpl);
  return {
    ok: true,
    provider: "dropbox",
    id: data?.metadata?.id || null,
    name: data?.metadata?.name || null,
    path: data?.metadata?.path_display || targetPath,
  };
}

module.exports = {
  DROPBOX_API_BASE,
  DROPBOX_CONTENT_BASE,
  DROPBOX_OAUTH_TOKEN_URL,
  verify,
  refreshToken,
  listFiles,
  readFile,
  writeFile,
  deleteFile,
};
