import { useEffect, useState } from "react";
import { AlertCircle, Plug, RefreshCw, Unplug } from "lucide-react";
import type { ManaBackendClient } from "../api/backendClient";
import type { ConnectorItem, McpHealthReport, McpServerStatus } from "../types/mana";

interface McpServersPanelProps {
  client: ManaBackendClient;
}

const STATUS_DOT: Record<string, string> = {
  connected: "bg-emerald-500",
  failed: "bg-red-500",
  disconnected: "bg-[var(--mana-muted)]/50",
  disabled: "bg-[var(--mana-muted)]/30",
  idle: "bg-amber-400",
};

const STATUS_LABEL: Record<string, string> = {
  connected: "Connected",
  failed: "Failed",
  disconnected: "Disconnected",
  disabled: "Disabled",
  idle: "Ready",
};

function formatTransport(server: McpServerStatus): string {
  if (server.transport?.kind === "http") {
    return server.transport.url || "http";
  }
  const cmd = server.transport?.command || "stdio";
  const args = Array.isArray(server.transport?.args) ? server.transport.args.join(" ") : "";
  return args ? `${cmd} ${args}` : cmd;
}

export function McpServersPanel({ client }: McpServersPanelProps) {
  const [health, setHealth] = useState<McpHealthReport | null>(null);
  const [connectors, setConnectors] = useState<ConnectorItem[]>([]);
  const [checkingAll, setCheckingAll] = useState(false);
  const [busyServerId, setBusyServerId] = useState<string | null>(null);
  const [busyPluginKey, setBusyPluginKey] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const loadData = async (probe = false) => {
    if (probe) setCheckingAll(true);
    setErrorBanner(null);
    try {
      const [hRes, cRes] = await Promise.allSettled([
        client.getMcpHealth(probe),
        client.getConnectors(),
      ]);
      if (hRes.status === "fulfilled") {
        setHealth(hRes.value);
      } else {
        setErrorBanner(
          hRes.reason instanceof Error ? hRes.reason.message : "Failed to load MCP server health"
        );
      }
      if (cRes.status === "fulfilled") {
        setConnectors(cRes.value.connectors ?? []);
      }
    } finally {
      if (probe) setCheckingAll(false);
    }
  };

  useEffect(() => {
    void loadData(false);
  }, [client]);

  const handleCheckServer = async (id: string) => {
    setBusyServerId(id);
    try {
      await client.checkMcpServer(id);
      await loadData(false);
    } catch (e) {
      setErrorBanner(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyServerId(null);
    }
  };

  const handleDisconnectServer = async (id: string) => {
    setBusyServerId(id);
    try {
      await client.disconnectMcpServer(id);
      await loadData(false);
    } catch (e) {
      setErrorBanner(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyServerId(null);
    }
  };

  const handleTogglePlugin = async (key: string, nextEnabled: boolean) => {
    setBusyPluginKey(key);
    try {
      await client.setPluginEnabled(key, nextEnabled);
      await loadData(false);
    } catch (e) {
      setErrorBanner(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyPluginKey(null);
    }
  };

  const servers = health?.servers ?? [];
  const pluginConnectors = connectors.filter((c) => c.kind === "plugin");

  return (
    <div className="space-y-4">
      <div className="p-3 rounded-lg bg-[var(--mana-panel2)] border border-[var(--mana-border)] space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <div>
            <div className="flex items-center gap-1.5 font-medium text-[var(--mana-text)]">
              <Plug className="w-4 h-4 text-[var(--mana-accent)]" />
              <span>MCP Servers</span>
            </div>
            <div className="text-[11px] text-[var(--mana-muted)]">
              {health
                ? `${health.count} registered · ${health.connectedCount} connected · ${health.failedCount} failed`
                : "Checking registered MCP servers..."}
            </div>
          </div>
          <button
            type="button"
            onClick={() => void loadData(true)}
            disabled={checkingAll}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-[var(--mana-panel)] border border-[var(--mana-border)] hover:border-[var(--mana-accent)] disabled:opacity-50"
          >
            <RefreshCw className={`w-3 h-3 ${checkingAll ? "animate-spin" : ""}`} />
            <span>Check all</span>
          </button>
        </div>

        {errorBanner && (
          <div
            role="alert"
            className="flex items-center gap-1.5 px-2.5 py-1.5 rounded bg-red-500/10 border border-red-500/30 text-red-400 text-[11px]"
          >
            <AlertCircle className="w-3.5 h-3.5 shrink-0" />
            <span className="break-words">{errorBanner}</span>
          </div>
        )}

        {servers.length === 0 ? (
          <div className="text-[11px] text-[var(--mana-muted)] py-2">
            No MCP servers registered yet.
          </div>
        ) : (
          <div className="space-y-2">
            {servers.map((srv) => {
              const busy = busyServerId === srv.id;
              return (
                <div
                  key={srv.id}
                  data-mcp-server={srv.name}
                  className="p-2.5 rounded-lg bg-[var(--mana-panel)] border border-[var(--mana-border)] space-y-1.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <span
                        className={`w-2 h-2 rounded-full shrink-0 ${STATUS_DOT[srv.status] || STATUS_DOT.disconnected}`}
                        aria-hidden="true"
                      />
                      <span className="font-semibold text-[var(--mana-text)] truncate">
                        {srv.name}
                      </span>
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--mana-panel2)] text-[var(--mana-muted)]">
                        {STATUS_LABEL[srv.status] || srv.status}
                      </span>
                      <span className="text-[10px] text-[var(--mana-muted)]">
                        {srv.toolCount}/{srv.registeredToolCount} tools
                      </span>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleCheckServer(srv.id)}
                        className="px-2 py-0.5 rounded border border-[var(--mana-border)] hover:border-[var(--mana-accent)] text-[11px] disabled:opacity-50"
                      >
                        Check
                      </button>
                      {srv.status === "connected" && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleDisconnectServer(srv.id)}
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-[var(--mana-border)] hover:text-red-400 text-[11px] disabled:opacity-50"
                        >
                          <Unplug className="w-3 h-3" />
                          <span>Disconnect</span>
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[10px] text-[var(--mana-muted)]">
                    <span className="font-mono truncate max-w-full">
                      {srv.transport?.kind}: {formatTransport(srv)}
                    </span>
                    {srv.lastSeen && <span>Last seen: {srv.lastSeen}</span>}
                  </div>
                  {srv.lastError && (
                    <div
                      role="alert"
                      className="flex items-start gap-1.5 px-2 py-1 rounded bg-red-500/10 border border-red-500/30 text-red-400 text-[11px]"
                    >
                      <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                      <span className="break-words">{srv.lastError}</span>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {pluginConnectors.length > 0 && (
        <div className="p-3 rounded-lg bg-[var(--mana-panel2)] border border-[var(--mana-border)] space-y-2">
          <div className="font-medium text-[var(--mana-text)]">External Service Connectors</div>
          <div className="space-y-1.5">
            {pluginConnectors.map((conn) => (
              <div
                key={conn.key}
                data-connector-plugin={conn.key}
                className="flex items-center justify-between gap-2 p-2 rounded bg-[var(--mana-panel)] border border-[var(--mana-border)]"
              >
                <div className="flex items-start gap-2 min-w-0">
                  <span
                    className={`w-2 h-2 rounded-full shrink-0 mt-1 ${STATUS_DOT[conn.status] || STATUS_DOT.idle}`}
                    aria-hidden="true"
                  />
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span className="font-medium text-[var(--mana-text)]">{conn.name}</span>
                      <span className="text-[10px] text-[var(--mana-muted)]">
                        {STATUS_LABEL[conn.status] || conn.status}
                      </span>
                    </div>
                    <div
                      className={`text-[11px] break-words ${
                        conn.status === "failed" ? "text-red-400" : "text-[var(--mana-muted)]"
                      }`}
                    >
                      {conn.message}
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  disabled={busyPluginKey === conn.key}
                  onClick={() => void handleTogglePlugin(conn.key, !conn.enabled)}
                  className={`px-2 py-1 rounded border text-[11px] shrink-0 ${
                    conn.enabled
                      ? "border-[var(--mana-accent)] text-[var(--mana-accent)]"
                      : "border-[var(--mana-border)] text-[var(--mana-muted)]"
                  }`}
                >
                  {conn.enabled ? "Enabled" : "Enable"}
                </button>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
