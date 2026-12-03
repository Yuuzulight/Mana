import { useEffect, useState, type FormEvent } from "react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { Download, FolderOpen, PackagePlus, RefreshCw, Trash2 } from "lucide-react";
import type { ManaBackendClient } from "../api/backendClient";
import { isTauriRuntime } from "../api/tauriBridge";
import type { PluginStoreEntry } from "../types/mana";

interface PluginStorePanelProps {
  client: ManaBackendClient;
}

export function PluginStorePanel({ client }: PluginStorePanelProps) {
  const [installed, setInstalled] = useState<PluginStoreEntry[]>([]);
  const [available, setAvailable] = useState<PluginStoreEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [storeError, setStoreError] = useState<string | null>(null);

  const [sourceType, setSourceType] = useState<"github" | "local">("github");
  const [urlOrPath, setUrlOrPath] = useState("");
  const [installing, setInstalling] = useState(false);
  const [busyPlugin, setBusyPlugin] = useState<string | null>(null);
  const [banner, setBanner] = useState<{ kind: "success" | "error"; text: string } | null>(null);

  const loadStore = async () => {
    setLoading(true);
    try {
      const data = await client.getPluginStore();
      const all = Array.isArray(data.all) ? data.all : [];
      setInstalled(all.filter((p) => Boolean(p?.installed)));
      setAvailable(all.filter((p) => !p?.installed));
      setStoreError(null);
    } catch (err) {
      setStoreError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadStore();
  }, [client]);

  const validateInput = (kind: "github" | "local", target: string): string | null => {
    const trimmed = target.trim();
    if (!trimmed) {
      return kind === "github"
        ? "Enter a GitHub plugin URL."
        : "Enter a local plugin folder, .zip archive, or manifest.json path.";
    }
    if (kind === "github") {
      try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== "https:") {
          return "GitHub plugin URLs must start with https://.";
        }
      } catch {
        return "GitHub plugin URLs must be valid https:// URLs.";
      }
    }
    return null;
  };

  const installFromSource = async (kind: "github" | "local", target: string, clearForm = false) => {
    const validationError = validateInput(kind, target);
    if (validationError) {
      setBanner({ kind: "error", text: validationError });
      return;
    }

    setInstalling(true);
    setBanner(null);
    try {
      const res = await client.installPlugin(kind, target.trim());
      if (res.success === false) {
        throw new Error(res.error || "Plugin installation failed.");
      }
      const label = [res.name || target.trim(), res.version ? `v${res.version}` : ""].filter(Boolean).join(" ");
      setBanner({ kind: "success", text: `Installed ${label}.` });
      if (clearForm) setUrlOrPath("");
      await loadStore();
    } catch (err) {
      setBanner({ kind: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setInstalling(false);
    }
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    void installFromSource(sourceType, urlOrPath, true);
  };

  const handleBrowseLocal = async (directory: boolean) => {
    if (!isTauriRuntime()) return;
    try {
      const selected = await openDialog({
        directory,
        multiple: false,
        title: directory ? "Select local plugin folder" : "Select plugin .zip or manifest.json",
        filters: directory
          ? undefined
          : [{ name: "Plugin archives or manifests", extensions: ["zip", "json"] }],
      });
      if (typeof selected === "string" && selected.trim()) {
        setSourceType("local");
        setUrlOrPath(selected);
      }
    } catch (err) {
      setBanner({ kind: "error", text: err instanceof Error ? err.message : String(err) });
    }
  };

  const handleToggle = async (plugin: PluginStoreEntry) => {
    setBusyPlugin(plugin.name);
    setBanner(null);
    try {
      const next = !plugin.enabled;
      await client.toggleStorePlugin(plugin.name, next);
      setBanner({ kind: "success", text: `${next ? "Enabled" : "Disabled"} ${plugin.name}.` });
      await loadStore();
    } catch (err) {
      setBanner({ kind: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusyPlugin(null);
    }
  };

  const handleUninstall = async (name: string) => {
    setBusyPlugin(name);
    setBanner(null);
    try {
      await client.uninstallPlugin(name);
      setBanner({ kind: "success", text: `Uninstalled ${name}.` });
      await loadStore();
    } catch (err) {
      setBanner({ kind: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusyPlugin(null);
    }
  };

  return (
    <div className="space-y-4">
      <div className="p-3 rounded-lg bg-[var(--mana-panel2)] border border-[var(--mana-border)] space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <PackagePlus className="w-4 h-4 text-[var(--mana-accent)]" />
            <div>
              <div className="text-xs font-medium">Install Plugin by URL or Path</div>
              <div className="text-[11px] text-[var(--mana-muted)]">
                Add plugins from a GitHub repository URL or a local folder, .zip archive, or manifest.json.
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void loadStore()}
            disabled={loading}
            className="flex items-center gap-1 px-2 py-1 rounded bg-[var(--mana-panel)] border border-[var(--mana-border)] text-[11px]"
          >
            <RefreshCw className={`w-3 h-3 ${loading ? "animate-spin" : ""}`} /> Refresh
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-2">
          <div className="flex flex-wrap gap-2 items-center">
            <label className="text-[11px] text-[var(--mana-muted)]" htmlFor="plugin-source-type">
              Source
            </label>
            <select
              id="plugin-source-type"
              aria-label="Plugin source type"
              value={sourceType}
              onChange={(e) => setSourceType(e.target.value as "github" | "local")}
              className="px-2 py-1 rounded bg-[var(--mana-panel)] border border-[var(--mana-border)] text-xs"
            >
              <option value="github">GitHub URL</option>
              <option value="local">Local folder / .zip</option>
            </select>

            <input
              type="text"
              aria-label="Plugin URL or path"
              value={urlOrPath}
              onChange={(e) => setUrlOrPath(e.target.value)}
              placeholder={
                sourceType === "github"
                  ? "https://github.com/owner/plugin-repo"
                  : "/path/to/plugin or C:\\Users\\you\\plugin.zip"
              }
              className="flex-1 min-w-[220px] px-2.5 py-1 rounded bg-[var(--mana-panel)] border border-[var(--mana-border)] text-xs font-mono"
            />

            {sourceType === "local" && isTauriRuntime() && (
              <>
                <button
                  type="button"
                  onClick={() => void handleBrowseLocal(true)}
                  className="flex items-center gap-1 px-2 py-1 rounded bg-[var(--mana-panel)] border border-[var(--mana-border)] text-[11px]"
                >
                  <FolderOpen className="w-3 h-3" /> Folder…
                </button>
                <button
                  type="button"
                  onClick={() => void handleBrowseLocal(false)}
                  className="px-2 py-1 rounded bg-[var(--mana-panel)] border border-[var(--mana-border)] text-[11px]"
                >
                  .zip…
                </button>
              </>
            )}

            <button
              type="submit"
              disabled={installing}
              className="flex items-center gap-1 px-3 py-1 rounded bg-[var(--mana-accent)] text-white text-xs disabled:opacity-60"
            >
              <Download className="w-3 h-3" /> {installing ? "Installing..." : "Install Plugin"}
            </button>
          </div>
        </form>

        {banner && (
          <div
            role="status"
            className={`px-2.5 py-1.5 rounded text-xs border ${
              banner.kind === "success"
                ? "bg-emerald-500/10 border-emerald-500/40 text-emerald-300"
                : "bg-red-500/10 border-red-500/40 text-red-300"
            }`}
          >
            {banner.text}
          </div>
        )}

        {storeError && (
          <div className="px-2.5 py-1.5 rounded text-xs bg-amber-500/10 border border-amber-500/40 text-amber-300">
            Could not load marketplace catalog ({storeError}). Direct URL or local path install still works above.
          </div>
        )}

        {installed.length > 0 && (
          <div className="space-y-1.5 pt-1">
            <div className="text-[11px] font-medium text-[var(--mana-muted)]">User Installed</div>
            {installed.map((plugin) => {
              const busy = busyPlugin === plugin.name;
              return (
                <div
                  key={plugin.name}
                  className="flex items-center justify-between gap-2 p-2 rounded bg-[var(--mana-panel)] border border-[var(--mana-border)]"
                >
                  <div className="min-w-0">
                    <div className="text-xs font-medium truncate">
                      {plugin.name}
                      {plugin.version ? (
                        <span className="ml-1.5 text-[10px] text-[var(--mana-muted)]">v{plugin.version}</span>
                      ) : null}
                    </div>
                    {plugin.description && (
                      <div className="text-[11px] text-[var(--mana-muted)] truncate">{plugin.description}</div>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleToggle(plugin)}
                      className="px-2 py-0.5 rounded bg-[var(--mana-panel2)] border border-[var(--mana-border)] text-[11px]"
                    >
                      {plugin.enabled ? "Disable" : "Enable"}
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      aria-label={`Uninstall ${plugin.name}`}
                      onClick={() => void handleUninstall(plugin.name)}
                      className="flex items-center gap-1 px-2 py-0.5 rounded bg-red-500/15 border border-red-500/30 text-red-300 text-[11px]"
                    >
                      <Trash2 className="w-3 h-3" /> Uninstall
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {available.length > 0 && (
          <div className="space-y-1.5 pt-1">
            <div className="text-[11px] font-medium text-[var(--mana-muted)]">Available Official Plugins</div>
            {available.map((plugin) => (
              <div
                key={plugin.name}
                className="flex items-center justify-between gap-2 p-2 rounded bg-[var(--mana-panel)] border border-[var(--mana-border)]"
              >
                <div className="min-w-0">
                  <div className="text-xs font-medium truncate">{plugin.name}</div>
                  <div className="text-[11px] text-[var(--mana-muted)] truncate">
                    {plugin.description || plugin.url}
                  </div>
                </div>
                {plugin.url && (
                  <button
                    type="button"
                    disabled={installing}
                    onClick={() => void installFromSource("github", plugin.url!)}
                    className="px-2.5 py-0.5 rounded bg-[var(--mana-accent)] text-white text-[11px] shrink-0"
                  >
                    Install
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
