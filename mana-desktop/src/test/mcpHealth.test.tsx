import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { McpServersPanel } from "../components/McpServersPanel";
import type { ManaBackendClient } from "../api/backendClient";
import type { ConnectorItem, McpHealthReport } from "../types/mana";

function makeFakeClient(health: McpHealthReport, connectors: ConnectorItem[] = []) {
  return {
    getMcpHealth: vi.fn().mockResolvedValue(health),
    getConnectors: vi.fn().mockResolvedValue({ ok: true, connectors }),
    checkMcpServer: vi.fn().mockResolvedValue({ ok: true, server: health.servers[0] }),
    disconnectMcpServer: vi.fn().mockResolvedValue({ ok: true, server: health.servers[0] }),
    setPluginEnabled: vi.fn().mockResolvedValue(undefined),
  } as unknown as ManaBackendClient;
}

describe("McpServersPanel (#644)", () => {
  it("shows empty state when no MCP servers are registered", async () => {
    const client = makeFakeClient({
      status: "configured",
      configured: true,
      message: "No MCP servers registered.",
      count: 0,
      connectedCount: 0,
      failedCount: 0,
      disconnectedCount: 0,
      servers: [],
    });

    render(<McpServersPanel client={client} />);
    expect(await screen.findByText(/No MCP servers registered yet/i)).toBeInTheDocument();
  });

  it("renders connected/failed MCP servers with tool counts, inline errors, and probes", async () => {
    const client = makeFakeClient(
      {
        status: "degraded",
        configured: true,
        message: "2 MCP server(s) registered (1 connected, 1 failed).",
        count: 2,
        connectedCount: 1,
        failedCount: 1,
        disconnectedCount: 0,
        servers: [
          {
            id: "s-ok",
            name: "docs-server",
            transport: { kind: "http", url: "https://docs.example.com/mcp" },
            allowedTools: ["search", "fetch"],
            status: "connected",
            lastSeen: "2026-12-02T12:00:00Z",
            lastError: null,
            toolCount: 2,
            registeredToolCount: 2,
          },
          {
            id: "s-bad",
            name: "broken-stdio",
            transport: { kind: "stdio", command: "missing-bin", args: ["--stdio"] },
            allowedTools: ["run"],
            status: "failed",
            lastSeen: null,
            lastError: "spawn missing-bin ENOENT",
            toolCount: 0,
            registeredToolCount: 1,
          },
        ],
      },
      [
        {
          kind: "plugin",
          key: "telegram",
          name: "Telegram",
          enabled: true,
          status: "failed",
          message: "BOT_TOKEN not configured",
        },
        {
          kind: "plugin",
          key: "obsidian",
          name: "Obsidian",
          enabled: true,
          status: "connected",
          message: "Vault synced",
        },
      ]
    );

    render(<McpServersPanel client={client} />);

    expect(await screen.findByText("docs-server")).toBeInTheDocument();
    expect(screen.getByText(/2 registered · 1 connected · 1 failed/i)).toBeInTheDocument();
    expect(screen.getByText("2/2 tools")).toBeInTheDocument();
    expect(screen.getByText("0/1 tools")).toBeInTheDocument();
    expect(screen.getByText("spawn missing-bin ENOENT")).toBeInTheDocument();

    expect(screen.getByText("Telegram")).toBeInTheDocument();
    expect(screen.getByText("BOT_TOKEN not configured")).toBeInTheDocument();
    expect(screen.getByText("Vault synced")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Check all/i }));
    await waitFor(() => {
      expect(client.getMcpHealth).toHaveBeenCalledWith(true);
    });

    const checkButtons = screen.getAllByRole("button", { name: "Check" });
    fireEvent.click(checkButtons[0]);
    await waitFor(() => {
      expect(client.checkMcpServer).toHaveBeenCalledWith("s-ok");
    });

    fireEvent.click(screen.getByRole("button", { name: /Disconnect/i }));
    await waitFor(() => {
      expect(client.disconnectMcpServer).toHaveBeenCalledWith("s-ok");
    });
  });
});
