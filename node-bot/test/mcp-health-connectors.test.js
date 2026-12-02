const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const express = require("express");
const test = require("node:test");

const { createApprovalGate } = require("../approval-gate");
const { createMcpClientRegistry } = require("../mcp-client-registry");
const { mcpClientCapability } = require("../capabilities/mcp-client-capability");
const { registerPluginRoutes, buildConnectorsList } = require("../routes/plugins");
const { withServer } = require("./helpers");

function createTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "mana-mcp-health-"));
}

function createFakeSdk({ failNames = new Set(), toolsByName = {} } = {}) {
  class FakeTransport {
    constructor(opts) {
      this.opts = opts;
    }
  }
  class FakeClient {
    async connect(transport) {
      const target = transport?.opts?.command || transport?.opts?.href || "";
      for (const bad of failNames) {
        if (String(target).includes(bad)) {
          throw new Error(`spawn ${bad} ENOENT`);
        }
      }
      this.target = target;
    }
    async listTools() {
      for (const [key, list] of Object.entries(toolsByName)) {
        if (String(this.target).includes(key)) {
          return { tools: list };
        }
      }
      return { tools: [{ name: "search" }, { name: "extra_unapproved" }] };
    }
    async close() {}
  }
  return {
    Client: FakeClient,
    StdioClientTransport: FakeTransport,
    StreamableHTTPClientTransport: FakeTransport,
    getDefaultEnvironment: () => ({}),
  };
}

test("per-server MCP health transitions across disconnected, connected, failed, and disconnect (#644)", async () => {
  const approvalGate = createApprovalGate({ dataDir: createTempDir() });
  let clock = 0;
  const registry = createMcpClientRegistry({
    dataDir: createTempDir(),
    approvalGate,
    sdk: createFakeSdk({ failNames: new Set(["broken-bin"]) }),
    now: () => `2026-12-02T12:00:0${++clock}Z`,
    malwareCheck: async () => {},
  });

  const regOk = await registry.registerServer({
    name: "good-docs",
    transport: { kind: "http", url: "https://docs.example.com/mcp" },
    allowedTools: ["search"],
  });
  await approvalGate.decide(regOk.requestId, "allow-once");

  const regBad = await registry.registerServer({
    name: "broken-cli",
    transport: { kind: "stdio", command: "broken-bin", args: [] },
    allowedTools: ["run"],
  });
  await approvalGate.decide(regBad.requestId, "allow-once");

  // Initially disconnected with zero discovered tools
  const initial = registry.listServerStatuses();
  assert.equal(initial.length, 2);
  assert.equal(initial[0].status, "disconnected");
  assert.equal(initial[0].registeredToolCount, 1);

  // Probing marks good-docs connected (only allowed tools counted) and broken-cli failed with inline error
  const probed = await registry.probeAllServers();
  const good = probed.find((s) => s.name === "good-docs");
  const broken = probed.find((s) => s.name === "broken-cli");
  assert.equal(good.status, "connected");
  assert.equal(good.toolCount, 1);
  assert.ok(good.lastSeen);
  assert.equal(good.lastError, null);

  assert.equal(broken.status, "failed");
  assert.match(broken.lastError, /broken-bin ENOENT/);

  const summary = mcpClientCapability.getHealth({ mcpClientRegistry: registry });
  assert.equal(summary.status, "degraded");
  assert.equal(summary.count, 2);
  assert.equal(summary.connectedCount, 1);
  assert.equal(summary.failedCount, 1);

  // Disconnecting transitions server back to disconnected
  registry.disconnect(good.id);
  const afterDisconnect = registry.getServerHealth(good.id);
  assert.equal(afterDisconnect.status, "disconnected");
});

test("HTTP health/check/disconnect endpoints and GET /connectors merge work end-to-end (#644)", async () => {
  const approvalGate = createApprovalGate({ dataDir: createTempDir() });
  const registry = createMcpClientRegistry({
    dataDir: createTempDir(),
    approvalGate,
    sdk: createFakeSdk({ failNames: new Set(["bad.invalid"]) }),
    malwareCheck: async () => {},
  });

  const reg1 = await registry.registerServer({
    name: "healthy-mcp",
    transport: { kind: "http", url: "https://ok.example.com/mcp" },
    allowedTools: ["search"],
  });
  await approvalGate.decide(reg1.requestId, "allow-once");

  const reg2 = await registry.registerServer({
    name: "down-mcp",
    transport: { kind: "http", url: "https://bad.invalid/mcp" },
    allowedTools: ["fetch"],
  });
  await approvalGate.decide(reg2.requestId, "allow-once");

  const fakeSettings = {
    isEnabled: (key, def) => (key === "discord" ? false : def),
  };
  const fakeCaps = [
    {
      key: "telegram",
      name: "Telegram",
      category: "bridges",
      description: "Bot bridge",
      getHealth: () => ({ status: "unconfigured", configured: false, error: "BOT_TOKEN not set" }),
    },
    {
      key: "obsidian",
      name: "Obsidian Vault",
      category: "memory",
      description: "Markdown notes",
      getHealth: () => ({ status: "ready", configured: true, message: "Vault synced" }),
    },
    {
      key: "discord",
      name: "Discord",
      category: "bridges",
      description: "Discord bridge",
      getHealth: () => ({ status: "ready", configured: true }),
    },
  ];

  const app = express();
  app.use(express.json());
  mcpClientCapability.registerRoutes(app, { mcpClientRegistry: registry });
  registerPluginRoutes({
    app,
    mcpClientRegistry: registry,
    capabilities: fakeCaps,
    capabilityContext: {},
    activePluginSettingsStore: fakeSettings,
  });

  await withServer(app, async (baseUrl) => {
    const probed = await fetch(`${baseUrl}/mcp-clients/health?probe=1`).then((r) => r.json());
    assert.equal(probed.ok, true);
    assert.equal(probed.count, 2);
    assert.equal(probed.connectedCount, 1);
    assert.equal(probed.failedCount, 1);

    const healthyId = probed.servers.find((s) => s.name === "healthy-mcp").id;
    const disc = await fetch(`${baseUrl}/mcp-clients/servers/${healthyId}/disconnect`, {
      method: "POST",
    }).then((r) => r.json());
    assert.equal(disc.ok, true);
    assert.equal(disc.server.status, "disconnected");

    const recheck = await fetch(`${baseUrl}/mcp-clients/servers/${healthyId}/check`, {
      method: "POST",
    }).then((r) => r.json());
    assert.equal(recheck.ok, true);
    assert.equal(recheck.server.status, "connected");

    const missing = await fetch(`${baseUrl}/mcp-clients/servers/does-not-exist/check`, {
      method: "POST",
    });
    assert.equal(missing.status, 404);

    const connRes = await fetch(`${baseUrl}/connectors`).then((r) => r.json());
    assert.equal(connRes.ok, true);
    assert.equal(connRes.connectors.length, 5);

    const tg = connRes.connectors.find((c) => c.key === "telegram");
    const ob = connRes.connectors.find((c) => c.key === "obsidian");
    const dc = connRes.connectors.find((c) => c.key === "discord");
    const downMcp = connRes.connectors.find((c) => c.name === "down-mcp");
    assert.equal(tg.status, "failed");
    assert.match(tg.message, /BOT_TOKEN/);
    assert.equal(ob.status, "connected");
    assert.equal(dc.status, "disabled");
    assert.equal(downMcp.kind, "mcp");
    assert.equal(downMcp.status, "failed");
  });

  // Also test buildConnectorsList directly with empty context
  assert.deepEqual(buildConnectorsList(), []);
});
