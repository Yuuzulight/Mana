import { useEffect, useState, type FormEvent } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { AlertCircle, KeyRound, LogOut, Plug, Plus, RefreshCw, Unplug } from "lucide-react";
import type { ManaBackendClient } from "../api/backendClient";
import { isTauriRuntime } from "../api/tauriBridge";
import type { ConnectorItem, McpHealthReport, McpServerAuthStatus, McpServerStatus } from "../types/mana";

interface McpServersPanelProps {
  client: ManaBackendClient;
  openExternalUrl?: (url: string) => Promise<void> | void;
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

const AUTH_BADGE_STYLE: Record<McpServerAuthStatus["status"], string> = {
  none: "",
  signed_in: "bg-emerald-500/15 text-emerald-400",
  expired: "bg-amber-500/15 text-amber-400",
  signed_out: "bg-amber-500/15 text-amber-400",
  authorizing: "bg-sky-500/15 text-sky-400",
};

const AUTH_LABEL: Record<McpServerAuthStatus["status"], string> = {
  none: "",
  signed_in: "Signed in",
  expired: "Expired",
  signed_out: "Sign in required",
  authorizing: "Signing in…",
};

function formatTransport(server: McpServerStatus): string {
  if (server.transport?.kind === "http") {
    return server.transport.url || "http";
  }
  const cmd = server.transport?.command || "stdio";
  const args = Array.isArray(server.transport?.args) ? server.transport.args.join(" ") : "";
  return args ? `${cmd} ${args}` : cmd;
}

async function defaultOpenExternalUrl(url: string) {
  if (isTauriRuntime()) {
    await openUrl(url);
  } else {
    window.open(url, "_blank", "noopener,noreferrer");
  }
}

export function McpServersPanel({ client, openExternalUrl = defaultOpenExternalUrl }: McpServersPanelProps) {
  const [health, setHealth] = useState<McpHealthReport | null>(null);
  const [connectors, setConnectors] = useState<ConnectorItem[]>([]);
  const [checkingAll, setCheckingAll] = useState(false);
  const [busyServerId, setBusyServerId] = useState<string | null>(null);
  const [busyPluginKey, setBusyPluginKey] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [statusNote, setStatusNote] = useState<string | null>(null);

  // Add server form (#1330 OAuth + stdio/HTTP)
  const [showAddForm, setShowAddForm] = useState(false);
  const [formName, setFormName] = useState("");
  const [formKind, setFormKind] = useState<"http" | "stdio">("http");
  const [formUrl, setFormUrl] = useState("");
  const [formCommand, setFormCommand] = useState("");
  const [formArgs, setFormArgs] = useState("");
  const [formTools, setFormTools] = useState("");
  const [formOAuth, setFormOAuth] = useState(false);
  const [formClientId, setFormClientId] = useState("");
  const [formScope, setFormScope] = useState("");
  const [submitting, setSubmitting] = useState(false);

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
    setErrorBanner(null);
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
    setErrorBanner(null);
    try {
      await client.disconnectMcpServer(id);
      await loadData(false);
    } catch (e) {
      setErrorBanner(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyServerId(null);
    }
  };

  const handleSignInServer = async (id: string) => {
    setBusyServerId(id);
    setErrorBanner(null);
    setStatusNote(null);
    try {
      const started = await client.startMcpOAuth(id);
      if (started.authorizationUrl) {
        await openExternalUrl(started.authorizationUrl);
        setStatusNote("Opened sign-in in your browser. Complete login there to connect.");
      }
      await loadData(false);
    } catch (e) {
      setErrorBanner(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyServerId(null);
    }
  };

  const handleSignOutServer = async (id: string) => {
    setBusyServerId(id);
    setErrorBanner(null);
    setStatusNote(null);
    try {
      await client.disconnectMcpOAuth(id);
      await loadData(false);
    } catch (e) {
      setErrorBanner(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyServerId(null);
    }
  };

  const handleAddServer = async (e: FormEvent) => {
    e.preventDefault();
    const allowedTools = formTools
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);
    if (!formName.trim() || allowedTools.length === 0) {
      setErrorBanner("Server name and at least one allowed tool are required.");
      return;
    }
    setSubmitting(true);
    setErrorBanner(null);
    setStatusNote(null);
    try {
      const transport =
        formKind === "http"
          ? {
              kind: "http" as const,
              url: formUrl.trim(),
              ...(formOAuth
                ? {
                    oauth: {
                      enabled: true,
                      ...(formClientId.trim() ? { clientId: formClientId.trim() } : {}),
                      ...(formScope.trim() ? { scope: formScope.trim() } : {}),
                    },
                  }
                : {}),
            }
          : {
              kind: "stdio" as const,
              command: formCommand.trim(),
              args: formArgs
                .split(/\s+/)
                .map((a) => a.trim())
                .filter(Boolean),
            };
      const res = await client.registerMcpServer({
        name: formName.trim(),
        transport,
        allowedTools,
      });
      setShowAddForm(false);
      setFormName("");
      setFormUrl("");
      setFormCommand("");
      setFormArgs("");
      setFormTools("");
      setFormClientId("");
      setFormScope("");
      if (res.serverId && formKind === "http" && formOAuth) {
        await handleSignInServer(res.serverId);
      } else if (res.status === "pending") {
        setStatusNote(
          formKind === "http" && formOAuth
            ? `Approval requested (${res.requestId}). Approve registration, then click Sign in.`
            : `Approval requested (${res.requestId}).`
        );
      }
      await loadData(false);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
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
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setShowAddForm((v) => !v)}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-[var(--mana-panel)] border border-[var(--mana-border)] hover:border-[var(--mana-accent)]"
            >
              <Plus className="w-3 h-3" />
              <span>Add server</span>
            </button>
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
        </div>

        {showAddForm && (
          <form
            onSubmit={(e) => void handleAddServer(e)}
            className="p-2.5 rounded-lg bg-[var(--mana-panel)] border border-[var(--mana-border)] space-y-2 text-[11px]"
          >
            <div className="grid grid-cols-2 gap-2">
              <input
                type="text"
                placeholder="Server name (e.g. docs)"
                value={formName}
                onChange={(e) => setFormName(e.target.value)}
                className="px-2 py-1 rounded bg-[var(--mana-panel2)] border border-[var(--mana-border)]"
              />
              <select
                aria-label="MCP transport"
                value={formKind}
                onChange={(e) => setFormKind(e.target.value as "http" | "stdio")}
                className="px-2 py-1 rounded bg-[var(--mana-panel2)] border border-[var(--mana-border)]"
              >
                <option value="http">Remote HTTP</option>
                <option value="stdio">Local stdio command</option>
              </select>
            </div>
            {formKind === "http" ? (
              <div className="space-y-1.5">
                <input
                  type="url"
                  placeholder="https://mcp.example.com/mcp"
                  value={formUrl}
                  onChange={(e) => setFormUrl(e.target.value)}
                  className="w-full px-2 py-1 rounded bg-[var(--mana-panel2)] border border-[var(--mana-border)] font-mono"
                />
                <label className="flex items-center gap-1.5 text-[var(--mana-text)]">
                  <input
                    type="checkbox"
                    checked={formOAuth}
                    onChange={(e) => setFormOAuth(e.target.checked)}
                  />
                  <span>Requires OAuth sign-in</span>
                </label>
                {formOAuth && (
                  <div className="grid grid-cols-2 gap-2">
                    <input
                      type="text"
                      placeholder="Client ID (optional)"
                      value={formClientId}
                      onChange={(e) => setFormClientId(e.target.value)}
                      className="px-2 py-1 rounded bg-[var(--mana-panel2)] border border-[var(--mana-border)]"
                    />
                    <input
                      type="text"
                      placeholder="Scope (optional)"
                      value={formScope}
                      onChange={(e) => setFormScope(e.target.value)}
                      className="px-2 py-1 rounded bg-[var(--mana-panel2)] border border-[var(--mana-border)]"
                    />
                  </div>
                )}
              </div>
            ) : (
              <div className="grid grid-cols-2 gap-2">
                <input
                  type="text"
                  placeholder="Command (e.g. npx)"
                  value={formCommand}
                  onChange={(e) => setFormCommand(e.target.value)}
                  className="px-2 py-1 rounded bg-[var(--mana-panel2)] border border-[var(--mana-border)] font-mono"
                />
                <input
                  type="text"
                  placeholder="Args (space-separated)"
                  value={formArgs}
                  onChange={(e) => setFormArgs(e.target.value)}
                  className="px-2 py-1 rounded bg-[var(--mana-panel2)] border border-[var(--mana-border)] font-mono"
                />
              </div>
            )}
            <input
              type="text"
              placeholder="Allowed tools (comma-separated, e.g. search, fetch)"
              value={formTools}
              onChange={(e) => setFormTools(e.target.value)}
              className="w-full px-2 py-1 rounded bg-[var(--mana-panel2)] border border-[var(--mana-border)] font-mono"
            />
            <div className="flex justify-end gap-1.5">
              <button
                type="button"
                onClick={() => setShowAddForm(false)}
                className="px-2.5 py-1 rounded border border-[var(--mana-border)]"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="px-2.5 py-1 rounded bg-[var(--mana-accent)] text-white disabled:opacity-50"
              >
                Save server
              </button>
            </div>
          </form>
        )}

        {statusNote && (
          <div className="px-2.5 py-1.5 rounded bg-[var(--mana-panel)] border border-[var(--mana-accent)]/40 text-[var(--mana-text)] text-[11px]">
            {statusNote}
          </div>
        )}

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
              const auth = srv.auth;
              const showOAuthControls =
                srv.transport?.kind === "http" &&
                (srv.transport?.oauth?.enabled || (auth && auth.status !== "none"));
              const inlineError = srv.lastError || auth?.lastAuthError || null;
              return (
                <div
                  key={srv.id}
                  data-mcp-server={srv.name}
                  className="p-2.5 rounded-lg bg-[var(--mana-panel)] border border-[var(--mana-border)] space-y-1.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5 min-w-0">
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
                      {auth && auth.status !== "none" && (
                        <span
                          className={`text-[10px] px-1.5 py-0.5 rounded font-medium ${AUTH_BADGE_STYLE[auth.status]}`}
                        >
                          {AUTH_LABEL[auth.status]}
                        </span>
                      )}
                      <span className="text-[10px] text-[var(--mana-muted)]">
                        {srv.toolCount}/{srv.registeredToolCount} tools
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-1 shrink-0">
                      {showOAuthControls && (
                        <>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handleSignInServer(srv.id)}
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-[var(--mana-accent)]/50 text-[var(--mana-accent)] hover:bg-[var(--mana-accent)]/10 text-[11px] disabled:opacity-50"
                          >
                            <KeyRound className="w-3 h-3" />
                            <span>
                              {auth?.status === "signed_in" || auth?.status === "expired"
                                ? "Sign in again"
                                : "Sign in"}
                            </span>
                          </button>
                          {(auth?.status === "signed_in" || auth?.status === "expired") && (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void handleSignOutServer(srv.id)}
                              className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-[var(--mana-border)] hover:text-red-400 text-[11px] disabled:opacity-50"
                            >
                              <LogOut className="w-3 h-3" />
                              <span>Sign out</span>
                            </button>
                          )}
                        </>
                      )}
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
                  {inlineError && (
                    <div
                      role="alert"
                      className="flex items-start gap-1.5 px-2 py-1 rounded bg-red-500/10 border border-red-500/30 text-red-400 text-[11px]"
                    >
                      <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                      <span className="break-words">{inlineError}</span>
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
