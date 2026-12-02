// #1330: OAuth 2.1 + Authorization Code + PKCE + loopback redirect handler
// for remote Streamable HTTP MCP servers, with automatic refresh and
// local-only mode enforcement.
const crypto = require("node:crypto");
const http = require("node:http");
const { assertLocalUrl } = require("./local-only");

function escapeHtml(raw) {
  return String(raw || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function htmlPage(title, bodyText) {
  return [
    "<!doctype html>",
    '<html lang="en"><head><meta charset="utf-8"><title>',
    escapeHtml(title),
    "</title><style>body{font-family:system-ui,sans-serif;max-width:460px;margin:48px auto;padding:0 16px;line-height:1.5}</style></head>",
    `<body><h2>${escapeHtml(title)}</h2><p>${escapeHtml(bodyText)}</p></body></html>`,
  ].join("");
}

function tagLocalOnlyError(err) {
  if (err && typeof err === "object") err.code = "LOCAL_ONLY";
  return err;
}

function checkLocalAllowed(url, what, env) {
  try {
    assertLocalUrl(url, what, env);
  } catch (e) {
    throw tagLocalOnlyError(e);
  }
}

function assertHttpEndpoint(rawUrl, label) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid OAuth ${label} URL`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new Error(`OAuth ${label} URL must use http or https`);
  }
  return u.href;
}

function generatePkce() {
  const codeVerifier = crypto.randomBytes(32).toString("base64url");
  const codeChallenge = crypto.createHash("sha256").update(codeVerifier).digest("base64url");
  return { codeVerifier, codeChallenge };
}

function createMcpOAuthManager({
  store,
  env = process.env,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  callbackTimeoutMs = 300000,
} = {}) {
  const pendingFlows = new Map();

  function closePendingFlow(serverId) {
    const flow = pendingFlows.get(serverId);
    if (!flow) return;
    pendingFlows.delete(serverId);
    clearTimeout(flow.timer);
    try {
      flow.httpServer.close();
    } catch {}
  }

  async function discoverOAuthEndpoints(server) {
    const oauthCfg = server?.transport?.oauth || {};
    const serverOrigin = new URL(server.transport.url).origin;
    let authorizationUrl = oauthCfg.authorizationUrl
      ? assertHttpEndpoint(oauthCfg.authorizationUrl, "authorization")
      : null;
    let tokenUrl = oauthCfg.tokenUrl ? assertHttpEndpoint(oauthCfg.tokenUrl, "token") : null;
    let issuer = oauthCfg.issuer || null;

    if (!authorizationUrl || !tokenUrl) {
      checkLocalAllowed(server.transport.url, `discovering OAuth metadata for MCP server "${server.name}"`, env);
      let authServerBase = serverOrigin;
      try {
        const prmResp = await fetchImpl(`${serverOrigin}/.well-known/oauth-protected-resource`);
        if (prmResp?.ok) {
          const prm = await prmResp.json();
          if (Array.isArray(prm?.authorization_servers) && prm.authorization_servers[0]) {
            authServerBase = assertHttpEndpoint(prm.authorization_servers[0], "authorization_server").replace(/\/+$/, "");
          }
        }
      } catch {}

      try {
        checkLocalAllowed(authServerBase, `discovering OAuth server metadata for "${server.name}"`, env);
        const asResp = await fetchImpl(`${authServerBase}/.well-known/oauth-authorization-server`);
        if (asResp?.ok) {
          const meta = await asResp.json();
          if (!authorizationUrl && meta?.authorization_endpoint) {
            authorizationUrl = assertHttpEndpoint(meta.authorization_endpoint, "authorization");
          }
          if (!tokenUrl && meta?.token_endpoint) {
            tokenUrl = assertHttpEndpoint(meta.token_endpoint, "token");
          }
          if (!issuer && meta?.issuer) {
            issuer = String(meta.issuer);
          }
        }
      } catch (e) {
        if (e?.code === "LOCAL_ONLY") throw e;
      }
    }

    if (!authorizationUrl || !tokenUrl) {
      throw new Error(
        `Could not discover OAuth endpoints for "${server.name}". Provide authorizationUrl and tokenUrl or configure /.well-known/oauth-authorization-server.`,
      );
    }

    checkLocalAllowed(authorizationUrl, `signing in to MCP server "${server.name}"`, env);
    checkLocalAllowed(tokenUrl, `exchanging OAuth token for MCP server "${server.name}"`, env);

    return {
      authorizationUrl,
      tokenUrl,
      clientId: String(oauthCfg.clientId || store.getRecord(server.id)?.clientInformation?.client_id || "mana-mcp-client"),
      scope: oauthCfg.scope ? String(oauthCfg.scope) : undefined,
      issuer,
    };
  }

  async function postForm(url, params) {
    const resp = await fetchImpl(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: new URLSearchParams(params).toString(),
    });
    const text = await resp.text();
    let parsed = {};
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = {};
    }
    if (!resp.ok) {
      throw new Error(parsed.error_description || parsed.error || `OAuth token request failed (HTTP ${resp.status})`);
    }
    if (!parsed.access_token) {
      throw new Error("OAuth token response did not include an access_token");
    }
    return parsed;
  }

  async function ensureFreshToken(server) {
    checkLocalAllowed(server.transport.url, `connecting to MCP server "${server.name}"`, env);
    const rec = store.getRecord(server.id);
    const tokens = rec?.tokens;
    if (!tokens?.access_token) return null;

    const expiresAt = Number.isFinite(Number(tokens.expires_at)) ? Number(tokens.expires_at) : null;
    const needsRefresh = expiresAt !== null && expiresAt <= now() + 60 * 1000;
    if (!needsRefresh) {
      return tokens.access_token;
    }

    if (!tokens.refresh_token) {
      store.setLastAuthError(server.id, "Access token expired; sign in again.");
      return null;
    }

    try {
      const endpoints = await discoverOAuthEndpoints(server);
      const refreshed = await postForm(endpoints.tokenUrl, {
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token,
        client_id: endpoints.clientId,
      });
      const merged = {
        ...refreshed,
        refresh_token: refreshed.refresh_token || tokens.refresh_token,
        issuer: endpoints.issuer || tokens.issuer,
      };
      store.saveTokens(server.id, merged);
      return merged.access_token;
    } catch (e) {
      if (e?.code === "LOCAL_ONLY") throw e;
      store.setLastAuthError(server.id, e?.message || "Token refresh failed; sign in again.");
      return null;
    }
  }

  function createAuthProvider(server) {
    const flow = pendingFlows.get(server.id);
    return {
      get redirectUrl() {
        return flow?.redirectUri;
      },
      get clientMetadata() {
        return {
          client_name: "Mana Desktop",
          redirect_uris: flow?.redirectUri ? [flow.redirectUri] : [],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        };
      },
      state: () => flow?.state || crypto.randomBytes(16).toString("hex"),
      clientInformation: () => store.getRecord(server.id)?.clientInformation || undefined,
      saveClientInformation: (info) => {
        store.saveClientInformation(server.id, info);
      },
      tokens: () => store.getRecord(server.id)?.tokens || undefined,
      saveTokens: (tokens) => {
        store.saveTokens(server.id, tokens);
      },
      redirectToAuthorization: () => {},
      saveCodeVerifier: (verifier) => {
        store.saveCodeVerifier(server.id, verifier);
      },
      codeVerifier: () => store.getCodeVerifier(server.id) || "",
      invalidateCredentials: (scope) => {
        if (scope === "all") store.clearServer(server.id);
        else if (scope === "tokens") store.clearTokens(server.id);
      },
    };
  }

  async function startSignIn(server, { onComplete } = {}) {
    if (!server || server.transport?.kind !== "http") {
      throw new Error("OAuth sign-in is only supported for HTTP MCP servers");
    }
    checkLocalAllowed(server.transport.url, `signing in to remote MCP server "${server.name}"`, env);

    closePendingFlow(server.id);
    const endpoints = await discoverOAuthEndpoints(server);
    const { codeVerifier, codeChallenge } = generatePkce();
    const expectedState = crypto.randomBytes(16).toString("base64url");
    store.saveCodeVerifier(server.id, codeVerifier);

    const serverPromise = new Promise((resolve, reject) => {
      const httpServer = http.createServer(async (req, res) => {
        try {
          const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
          if (reqUrl.pathname !== "/oauth/callback") {
            res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("Not found");
            return;
          }
          const oauthErr = reqUrl.searchParams.get("error");
          if (oauthErr) {
            const desc = reqUrl.searchParams.get("error_description") || oauthErr;
            store.setLastAuthError(server.id, desc);
            closePendingFlow(server.id);
            res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
            res.end(htmlPage("MCP Sign-In Cancelled", `Sign-in failed: ${desc}`));
            return;
          }
          const returnedState = reqUrl.searchParams.get("state");
          const code = reqUrl.searchParams.get("code");
          if (!returnedState || returnedState !== expectedState) {
            res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
            res.end(htmlPage("Invalid State", "OAuth state mismatch. Please retry sign-in from Mana."));
            return;
          }
          if (!code) {
            res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
            res.end(htmlPage("Missing Code", "Authorization code missing. Please retry sign-in from Mana."));
            return;
          }

          checkLocalAllowed(endpoints.tokenUrl, `exchanging OAuth token for MCP server "${server.name}"`, env);
          const flowState = pendingFlows.get(server.id);
          const verifier = store.getCodeVerifier(server.id) || codeVerifier;
          const tokenPayload = await postForm(endpoints.tokenUrl, {
            grant_type: "authorization_code",
            code,
            redirect_uri: flowState.redirectUri,
            client_id: endpoints.clientId,
            code_verifier: verifier,
          });
          store.saveTokens(server.id, {
            ...tokenPayload,
            ...(endpoints.issuer ? { issuer: endpoints.issuer } : {}),
          });
          closePendingFlow(server.id);
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(
            htmlPage(
              "Signed In to MCP Server",
              `Mana can now connect to ${server.name}. You can close this browser tab.`,
            ),
          );
          if (typeof onComplete === "function") {
            Promise.resolve(onComplete()).catch(() => {});
          }
        } catch (err) {
          store.setLastAuthError(server.id, err?.message || "OAuth sign-in failed");
          closePendingFlow(server.id);
          res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
          res.end(htmlPage("MCP Sign-In Failed", err?.message || "OAuth token exchange failed."));
        }
      });

      httpServer.on("error", reject);
      httpServer.listen(0, "127.0.0.1", () => {
        const addr = httpServer.address();
        const redirectUri = `http://127.0.0.1:${addr.port}/oauth/callback`;
        const timer = setTimeout(() => closePendingFlow(server.id), callbackTimeoutMs);
        timer.unref?.();
        pendingFlows.set(server.id, {
          httpServer,
          redirectUri,
          state: expectedState,
          timer,
        });
        resolve(redirectUri);
      });
    });

    const redirectUri = await serverPromise;
    const authUrl = new URL(endpoints.authorizationUrl);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", endpoints.clientId);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("code_challenge", codeChallenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("state", expectedState);
    if (endpoints.scope) {
      authUrl.searchParams.set("scope", endpoints.scope);
    }

    return {
      authorizationUrl: authUrl.href,
      redirectUri,
      state: expectedState,
      auth: getAuthStatus(server),
    };
  }

  function signOut(serverId) {
    closePendingFlow(serverId);
    store.clearTokens(serverId);
  }

  function clearServer(serverId) {
    closePendingFlow(serverId);
    store.clearServer(serverId);
  }

  function getAuthStatus(server) {
    if (!server) return null;
    const required = Boolean(server.transport?.kind === "http" && server.transport?.oauth?.enabled);
    const authorizing = pendingFlows.has(server.id);
    return store.getSafeAuthStatus(server.id, { required, authorizing });
  }

  function closeAll() {
    for (const serverId of [...pendingFlows.keys()]) {
      closePendingFlow(serverId);
    }
  }

  return {
    generatePkce,
    discoverOAuthEndpoints,
    ensureFreshToken,
    createAuthProvider,
    startSignIn,
    signOut,
    clearServer,
    getAuthStatus,
    closeAll,
  };
}

module.exports = {
  createMcpOAuthManager,
  generatePkce,
};
