const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const express = require("express");
const test = require("node:test");

const { createApprovalGate } = require("../approval-gate");
const { createMcpOAuthStore } = require("../mcp-oauth-store");
const { createMcpClientRegistry } = require("../mcp-client-registry");
const { mcpClientCapability } = require("../capabilities/mcp-client-capability");
const { withServer } = require("./helpers");

function createTempDir(prefix = "mana-mcp-oauth-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("mcp-oauth-store encrypts tokens at rest on disk and never leaks secrets in status (#1330)", () => {
  const dataDir = createTempDir();
  const store = createMcpOAuthStore({ dataDir, platform: "linux" });

  store.saveTokens("srv-1", {
    access_token: "super-secret-access-token",
    refresh_token: "super-secret-refresh-token",
    expires_in: 3600,
    scope: "read:tools",
    issuer: "https://auth.example.com",
  });

  const rawDisk = fs.readFileSync(store.filePath, "utf8");
  assert.equal(rawDisk.includes("super-secret-access-token"), false);
  assert.equal(rawDisk.includes("super-secret-refresh-token"), false);
  assert.ok(rawDisk.includes("aes256gcm:"));

  const status = store.getSafeAuthStatus("srv-1", { required: true });
  assert.equal(status.status, "signed_in");
  assert.equal(status.hasRefreshToken, true);
  assert.equal(status.scope, "read:tools");
  assert.equal(JSON.stringify(status).includes("super-secret"), false);
});

test("full PKCE S256 + state + loopback callback flow, Bearer connect, auto refresh, and disconnect (#1330)", async () => {
  const oauthApp = express();
  oauthApp.use(express.urlencoded({ extended: false }));

  let refreshCount = 0;
  let lastChallenge = null;
  let lastCode = null;
  oauthApp.get("/.well-known/oauth-authorization-server", (req, res) => {
    const base = `http://${req.headers.host}`;
    res.json({
      issuer: base,
      authorization_endpoint: `${base}/authorize`,
      token_endpoint: `${base}/token`,
    });
  });

  oauthApp.post("/token", (req, res) => {
    if (req.body.grant_type === "authorization_code") {
      const expected = crypto.createHash("sha256").update(req.body.code_verifier).digest("base64url");
      if (expected !== lastChallenge || req.body.code !== lastCode) {
        return res.status(400).json({ error: "invalid_grant" });
      }
      return res.json({
        access_token: "initial-access-tok",
        refresh_token: "initial-refresh-tok",
        expires_in: 5, // triggers refresh inside the 60s window on next connect!
        token_type: "Bearer",
      });
    }
    if (req.body.grant_type === "refresh_token" && req.body.refresh_token === "initial-refresh-tok") {
      refreshCount += 1;
      return res.json({
        access_token: "refreshed-access-tok",
        expires_in: 3600,
        token_type: "Bearer",
      });
    }
    return res.status(400).json({ error: "invalid_grant" });
  });

  await withServer(oauthApp, async (oauthBaseUrl) => {
    const capturedHeaders = [];
    class FakeTransport {
      constructor(url, opts = {}) {
        this.url = url;
        this.opts = opts;
      }
    }
    class FakeClient {
      async connect(transport) {
        capturedHeaders.push(transport?.opts?.requestInit?.headers?.Authorization || null);
      }
      async listTools() {
        return { tools: [{ name: "remote_search" }] };
      }
      async close() {}
    }

    const dataDir = createTempDir();
    const approvalGate = createApprovalGate({ dataDir: createTempDir("mana-gate-") });
    const registry = createMcpClientRegistry({
      dataDir,
      approvalGate,
      env: {},
      oauthStore: createMcpOAuthStore({ dataDir, platform: "linux" }),
      sdk: {
        Client: FakeClient,
        StdioClientTransport: FakeTransport,
        StreamableHTTPClientTransport: FakeTransport,
        getDefaultEnvironment: () => ({}),
      },
    });

    const app = express();
    app.use(express.json());
    mcpClientCapability.registerRoutes(app, { mcpClientRegistry: registry });

    try {
      await withServer(app, async (apiUrl) => {
        const regRes = await fetch(`${apiUrl}/mcp-clients/servers`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: "remote-oauth",
            transport: {
              kind: "http",
              url: `${oauthBaseUrl}/mcp`,
              oauth: { enabled: true, clientId: "mana-test-client", scope: "mcp:tools" },
            },
            allowedTools: ["remote_search"],
          }),
        }).then((r) => r.json());
        await approvalGate.decide(regRes.requestId, "allow-once");

        const [srvBefore] = (await fetch(`${apiUrl}/mcp-clients/servers`).then((r) => r.json())).servers;
        assert.equal(srvBefore.auth.status, "signed_out");

        // Start sign-in -> produces PKCE S256 URL + ephemeral loopback redirect
        const startRes = await fetch(`${apiUrl}/mcp-clients/servers/${srvBefore.id}/oauth/start`, {
          method: "POST",
        }).then((r) => r.json());
        assert.equal(startRes.ok, true);
        const authUrl = new URL(startRes.authorizationUrl);
        assert.equal(authUrl.searchParams.get("code_challenge_method"), "S256");
        lastChallenge = authUrl.searchParams.get("code_challenge");
        const state = authUrl.searchParams.get("state");
        const redirectUri = authUrl.searchParams.get("redirect_uri");
        assert.match(redirectUri, /^http:\/\/127\.0\.0\.1:\d+\/oauth\/callback$/);

        // Mismatched state is rejected with 400
        const badCb = await fetch(`${redirectUri}?code=abc&state=wrong-state`);
        assert.equal(badCb.status, 400);

        // Simulate browser completing authorization and hitting loopback callback
        lastCode = "auth-code-123";
        const goodCb = await fetch(`${redirectUri}?code=${lastCode}&state=${encodeURIComponent(state)}`);
        assert.equal(goodCb.status, 200);
        assert.match(await goodCb.text(), /Signed In to MCP Server/);

        // Wait briefly for post-callback probe & auto-refresh
        await new Promise((r) => setTimeout(r, 50));

        const [srvAfter] = (await fetch(`${apiUrl}/mcp-clients/servers`).then((r) => r.json())).servers;
        assert.equal(srvAfter.auth.status, "signed_in");
        assert.equal(srvAfter.status, "connected");
        assert.equal(refreshCount >= 1, true);
        assert.equal(capturedHeaders[0], "Bearer refreshed-access-tok");

        // Health endpoint must never expose tokens
        const healthPayload = await fetch(`${apiUrl}/mcp-clients/health`).then((r) => r.json());
        const healthText = JSON.stringify(healthPayload);
        assert.equal(healthText.includes("refreshed-access-tok"), false);
        assert.equal(healthText.includes("initial-refresh-tok"), false);

        // Disconnect / sign out clears tokens & disconnects client
        const disc = await fetch(`${apiUrl}/mcp-clients/servers/${srvBefore.id}/oauth/disconnect`, {
          method: "POST",
        }).then((r) => r.json());
        assert.equal(disc.ok, true);
        assert.equal(disc.server.auth.status, "signed_out");
        assert.equal(disc.server.status, "disconnected");
      });
    } finally {
      registry.disconnectAll();
    }
  });
});

test("local-only mode blocks OAuth sign-in for remote MCP servers with 403 explanation (#1330)", async () => {
  const dataDir = createTempDir();
  const approvalGate = createApprovalGate({ dataDir: createTempDir("mana-gate-lo-") });
  const registry = createMcpClientRegistry({
    dataDir,
    approvalGate,
    env: { MANA_LOCAL_ONLY: "1" },
    oauthStore: createMcpOAuthStore({ dataDir, platform: "linux" }),
    sdk: {
      Client: class {},
      StdioClientTransport: class {},
      StreamableHTTPClientTransport: class {},
      getDefaultEnvironment: () => ({}),
    },
  });

  const app = express();
  app.use(express.json());
  mcpClientCapability.registerRoutes(app, { mcpClientRegistry: registry });

  try {
    await withServer(app, async (apiUrl) => {
      const regRes = await fetch(`${apiUrl}/mcp-clients/servers`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "remote-corp",
          transport: {
            kind: "http",
            url: "https://remote.example.com/mcp",
            oauth: { enabled: true },
          },
          allowedTools: ["ping"],
        }),
      }).then((r) => r.json());
      await approvalGate.decide(regRes.requestId, "allow-once");

      const [srv] = (await fetch(`${apiUrl}/mcp-clients/servers`).then((r) => r.json())).servers;
      const startRes = await fetch(`${apiUrl}/mcp-clients/servers/${srv.id}/oauth/start`, {
        method: "POST",
      });
      assert.equal(startRes.status, 403);
      const errBody = await startRes.json();
      assert.match(errBody.error, /Local-only mode is on/i);
    });
  } finally {
    registry.disconnectAll();
  }
});
