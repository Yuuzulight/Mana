// Microsoft Graph OneDrive API v1.0 provider for cloud-sync-plugin (#559).
const path = require("node:path");
const { sanitizeErrorMessage } = require("../secret-store");

const GRAPH_API_BASE = "https://graph.microsoft.com/v1.0";
const MS_OAUTH_TOKEN_URL = "https://login.microsoftonline.com/common/oauth2/v2.0/token";

function requireAccessToken(creds) {
  const token = String(creds?.accessToken || creds?.token || "").trim();
  if (!token) {
    throw new Error("OneDrive accessToken is required");
  }
  return token;
}

function normalizeOneDrivePath(rawPath) {
  const str = String(rawPath || "").trim().replace(/\\/g, "/");
  if (str.includes("\0")) {
    throw new Error("Invalid OneDrive path");
  }
  const segments = str.split("/").filter(Boolean);
  for (const seg of segments) {
    if (seg === "." || seg === "..") {
      throw new Error("Path traversal segments are not allowed");
    }
  }
  return segments.join("/");
}

function encodeGraphPath(cleanPath) {
  return cleanPath
    .split("/")
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

function assertSafeItemId(rawId) {
  const id = String(rawId || "").trim();
  if (!id || !/^[a-zA-Z0-9!._-]+$/.test(id)) {
    throw new Error("Invalid OneDrive item ID");
  }
  return id;
}

function resolveTenantTokenUrl(tenantId) {
  if (!tenantId) return MS_OAUTH_TOKEN_URL;
  const clean = String(tenantId).trim();
  if (!/^[a-zA-Z0-9.-]+$/.test(clean)) {
    throw new Error("Invalid Microsoft tenantId");
  }
  return `https://login.microsoftonline.com/${encodeURIComponent(clean)}/oauth2/v2.0/token`;
}

async function graphRequest(accessToken, url, { method = "GET", headers = {}, body = undefined, expectText = false, fetchImpl = globalThis.fetch } = {}) {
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

  if (res.status === 204) {
    return expectText ? "" : {};
  }

  const text = await res.text();
  if (!res.ok) {
    let parsed = {};
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = {};
    }
    const msg = parsed?.error?.message || parsed?.error_description || text || `OneDrive Graph API HTTP ${res.status}`;
    const err = new Error(sanitizeErrorMessage(msg) || `OneDrive Graph API HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }

  if (expectText) return text;
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

async function verify(creds, fetchImpl = globalThis.fetch) {
  const accessToken = requireAccessToken(creds);
  const data = await graphRequest(accessToken, `${GRAPH_API_BASE}/me`, { fetchImpl });
  const account = data?.displayName || data?.userPrincipalName || data?.mail || data?.id || "OneDrive user";
  return {
    account: String(account),
    userId: data?.id || null,
    email: data?.mail || data?.userPrincipalName || null,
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
    throw new Error("OneDrive refreshToken is required");
  }
  if (!clientId) {
    throw new Error("OneDrive clientId is required to refresh token");
  }

  const params = new URLSearchParams({
    client_id: clientId,
    refresh_token: refresh,
    grant_type: "refresh_token",
  });
  if (clientSecret) {
    params.set("client_secret", clientSecret);
  }
  if (creds?.scope) {
    params.set("scope", String(creds.scope));
  }

  const tokenUrl = resolveTenantTokenUrl(creds?.tenantId);
  const res = await fetchImpl(tokenUrl, {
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
    const msg = parsed?.error_description || parsed?.error || `OneDrive OAuth refresh HTTP ${res.status}`;
    const err = new Error(sanitizeErrorMessage(msg) || "OneDrive OAuth refresh failed");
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
  const cleanPath = normalizeOneDrivePath(folderPath);

  let url;
  if (options.nextLink) {
    const parsed = new URL(String(options.nextLink));
    if (parsed.origin !== "https://graph.microsoft.com" || !parsed.pathname.startsWith("/v1.0/")) {
      throw new Error("Invalid OneDrive nextLink URL");
    }
    url = parsed.toString();
  } else if (options.itemId) {
    url = `${GRAPH_API_BASE}/me/drive/items/${encodeURIComponent(assertSafeItemId(options.itemId))}/children`;
  } else if (!cleanPath) {
    url = `${GRAPH_API_BASE}/me/drive/root/children`;
  } else {
    url = `${GRAPH_API_BASE}/me/drive/root:/${encodeGraphPath(cleanPath)}:/children`;
  }

  if (!options.nextLink && options.top != null) {
    const top = Math.max(1, Math.min(1000, Number(options.top) || 100));
    url += `?$top=${top}`;
  }

  const data = await graphRequest(accessToken, url, { fetchImpl });
  const files = (Array.isArray(data.value) ? data.value : []).map((item) => ({
    id: item.id,
    name: item.name,
    isFolder: Boolean(item.folder),
    size: item.size != null ? Number(item.size) : null,
    modifiedTime: item.lastModifiedDateTime || null,
    webUrl: item.webUrl || null,
  }));

  return {
    provider: "onedrive",
    folder: cleanPath ? `/${cleanPath}` : "/",
    files,
    nextLink: data["@odata.nextLink"] || null,
  };
}

function buildItemTarget(fileIdOrPath, options = {}) {
  if (options.itemId) {
    const safeId = assertSafeItemId(options.itemId);
    return {
      primary: `${GRAPH_API_BASE}/me/drive/items/${encodeURIComponent(safeId)}`,
      fallback: null,
      displayPath: safeId,
    };
  }
  const raw = String(fileIdOrPath || "").trim();
  const cleanPath = normalizeOneDrivePath(raw);
  if (!cleanPath) {
    throw new Error("OneDrive file path or itemId is required");
  }
  const byPath = `${GRAPH_API_BASE}/me/drive/root:/${encodeGraphPath(cleanPath)}:`;
  if (options.byPath || raw.includes("/") || raw.includes("\\") || raw.includes(".")) {
    return { primary: byPath, fallback: null, displayPath: `/${cleanPath}` };
  }
  const safeId = assertSafeItemId(raw);
  return {
    primary: `${GRAPH_API_BASE}/me/drive/items/${encodeURIComponent(safeId)}`,
    fallback: byPath,
    displayPath: `/${cleanPath}`,
  };
}

async function readFile(creds, fileIdOrPath, options = {}, fetchImpl = globalThis.fetch) {
  const accessToken = requireAccessToken(creds);
  const target = buildItemTarget(fileIdOrPath, options);

  let content;
  try {
    content = await graphRequest(accessToken, `${target.primary}/content`, { expectText: true, fetchImpl });
  } catch (err) {
    if (err.status === 404 && target.fallback) {
      content = await graphRequest(accessToken, `${target.fallback}/content`, { expectText: true, fetchImpl });
    } else {
      throw err;
    }
  }

  return {
    provider: "onedrive",
    id: options.itemId || null,
    name: path.posix.basename(target.displayPath),
    path: target.displayPath,
    size: Buffer.byteLength(content, "utf8"),
    content,
  };
}

async function writeFile(creds, filePath, content, options = {}, fetchImpl = globalThis.fetch) {
  const accessToken = requireAccessToken(creds);
  const cleanPath = normalizeOneDrivePath(filePath);
  if (!cleanPath && !options.itemId) {
    throw new Error("OneDrive filePath is required");
  }

  const url = options.itemId
    ? `${GRAPH_API_BASE}/me/drive/items/${encodeURIComponent(assertSafeItemId(options.itemId))}/content`
    : `${GRAPH_API_BASE}/me/drive/root:/${encodeGraphPath(cleanPath)}:/content`;

  const body = typeof content === "string" || Buffer.isBuffer(content) ? content : String(content ?? "");
  const data = await graphRequest(accessToken, url, {
    method: "PUT",
    headers: {
      "Content-Type": String(options.contentType || "text/plain; charset=utf-8"),
    },
    body,
    fetchImpl,
  });

  return {
    provider: "onedrive",
    id: data.id || options.itemId || null,
    name: data.name || path.posix.basename(cleanPath || "file"),
    path: cleanPath ? `/${cleanPath}` : "/",
    size: data.size != null ? Number(data.size) : Buffer.byteLength(body, "utf8"),
    modifiedTime: data.lastModifiedDateTime || null,
    webUrl: data.webUrl || null,
  };
}

async function deleteFile(creds, fileIdOrPath, options = {}, fetchImpl = globalThis.fetch) {
  const accessToken = requireAccessToken(creds);
  if (options.itemId) {
    const safeId = assertSafeItemId(options.itemId);
    await graphRequest(accessToken, `${GRAPH_API_BASE}/me/drive/items/${encodeURIComponent(safeId)}`, {
      method: "DELETE",
      fetchImpl,
    });
    return { ok: true, provider: "onedrive", id: safeId, path: fileIdOrPath };
  }

  const raw = String(fileIdOrPath || "").trim();
  const cleanPath = normalizeOneDrivePath(raw);
  if (!cleanPath) {
    throw new Error("OneDrive file path or itemId is required");
  }
  const byPathUrl = `${GRAPH_API_BASE}/me/drive/root:/${encodeGraphPath(cleanPath)}`;
  if (options.byPath || raw.includes("/") || raw.includes("\\") || raw.includes(".")) {
    await graphRequest(accessToken, byPathUrl, { method: "DELETE", fetchImpl });
    return { ok: true, provider: "onedrive", path: `/${cleanPath}` };
  }

  const safeId = assertSafeItemId(raw);
  try {
    await graphRequest(accessToken, `${GRAPH_API_BASE}/me/drive/items/${encodeURIComponent(safeId)}`, {
      method: "DELETE",
      fetchImpl,
    });
    return { ok: true, provider: "onedrive", id: safeId, path: raw };
  } catch (err) {
    if (err.status === 404) {
      await graphRequest(accessToken, byPathUrl, { method: "DELETE", fetchImpl });
      return { ok: true, provider: "onedrive", path: `/${cleanPath}` };
    }
    throw err;
  }
}

module.exports = {
  GRAPH_API_BASE,
  MS_OAUTH_TOKEN_URL,
  verify,
  refreshToken,
  listFiles,
  readFile,
  writeFile,
  deleteFile,
};
