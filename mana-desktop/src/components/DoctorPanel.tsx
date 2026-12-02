import { useEffect, useState } from "react";
import { RefreshCw, Cpu, CheckCircle2, AlertTriangle, XCircle } from "lucide-react";
import type { ManaBackendClient } from "../api/backendClient";
import { getBackendLogs, getHardwareProfile, getPlatformInfo } from "../api/tauriBridge";
import type { DoctorReport, HardwareProfile, McpHealthReport, PlatformInfo } from "../types/mana";

interface DoctorPanelProps {
  client: ManaBackendClient;
}

export function DoctorPanel({ client }: DoctorPanelProps) {
  const [doctor, setDoctor] = useState<DoctorReport | null>(null);
  const [hw, setHw] = useState<HardwareProfile | null>(null);
  const [platform, setPlatform] = useState<PlatformInfo | null>(null);
  const [resources, setResources] = useState<Record<string, unknown> | null>(null);
  const [mcpHealth, setMcpHealth] = useState<McpHealthReport | null>(null);
  const [logs, setLogs] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);

  const runChecks = async () => {
    setLoading(true);
    try {
      const [d, h, p, r, l, m] = await Promise.allSettled([
        client.getDoctor(),
        getHardwareProfile(),
        getPlatformInfo(),
        client.getResourcesStatus(),
        getBackendLogs(),
        client.getMcpHealth(false),
      ]);
      if (d.status === "fulfilled") setDoctor(d.value);
      if (h.status === "fulfilled") setHw(h.value);
      if (p.status === "fulfilled") setPlatform(p.value);
      if (r.status === "fulfilled") setResources(r.value);
      if (l.status === "fulfilled") setLogs(l.value);
      if (m.status === "fulfilled") setMcpHealth(m.value);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void runChecks();
  }, []);

  return (
    <div className="flex flex-col h-full p-3 space-y-3 text-xs overflow-y-auto">
      <div className="flex items-center justify-between">
        <span className="font-semibold text-[var(--mana-text)]">Doctor &amp; System Diagnostics</span>
        <button
          type="button"
          onClick={() => void runChecks()}
          disabled={loading}
          className="flex items-center gap-1 px-2.5 py-1 rounded bg-[var(--mana-accent)] text-white hover:opacity-90 disabled:opacity-50"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
          Run checks
        </button>
      </div>

      {hw && (
        <div className="p-2.5 rounded-lg bg-[var(--mana-panel2)] border border-[var(--mana-border)] space-y-1">
          <div className="flex items-center gap-1.5 font-medium text-[var(--mana-text)]">
            <Cpu className="w-3.5 h-3.5 text-[var(--mana-accent)]" />
            <span>
              {hw.os}/{hw.arch} · {hw.cpuCores} cores · {Math.round(hw.ramTotalMb / 1024)} GB RAM
            </span>
          </div>
          <div className="text-[11px] text-[var(--mana-muted)]">
            Backend: <strong className="text-[var(--mana-text)] uppercase">{hw.recommendedBackend}</strong> ·
            Tier: {hw.recommendedModelTier}
          </div>
          {hw.gpus.map((g, i) => (
            <div key={i} className="text-[11px] text-[var(--mana-muted)]">
              GPU: {g.name} ({g.vramTotalMb ? `${g.vramTotalMb} MB` : "shared"})
            </div>
          ))}
          {platform && (
            <div className="text-[11px] text-[var(--mana-muted)]">
              WebView: {platform.webviewEngine} ({platform.displayServer})
            </div>
          )}
        </div>
      )}

      {resources && (
        <div className="p-2 rounded bg-[var(--mana-panel2)] border border-[var(--mana-border)] text-[11px] font-mono">
          Resource Coordinator: {JSON.stringify(resources).slice(0, 180)}
        </div>
      )}

      {mcpHealth && (
        <div className="p-2.5 rounded-lg bg-[var(--mana-panel2)] border border-[var(--mana-border)] space-y-1">
          <div className="font-medium text-[var(--mana-text)]">MCP Servers</div>
          <div className="text-[11px] text-[var(--mana-muted)]">{mcpHealth.message}</div>
          {mcpHealth.servers
            .filter((s) => s.status === "failed" && s.lastError)
            .map((s) => (
              <div key={s.id} className="text-[11px] text-red-400 break-words">
                {s.name}: {s.lastError}
              </div>
            ))}
        </div>
      )}

      <div className="space-y-1.5">
        <div className="font-medium text-[var(--mana-muted)]">
          Backend Checks {doctor ? `(${doctor.summary.pass} pass · ${doctor.summary.warn} warn · ${doctor.summary.fail} fail)` : ""}
        </div>
        {(doctor?.checks ?? []).map((chk, idx) => (
          <div
            key={idx}
            className="flex items-start gap-2 p-2 rounded bg-[var(--mana-panel2)] border border-[var(--mana-border)]"
          >
            {chk.status === "pass" ? (
              <CheckCircle2 className="w-3.5 h-3.5 text-[var(--mana-green)] shrink-0 mt-0.5" />
            ) : chk.status === "warn" ? (
              <AlertTriangle className="w-3.5 h-3.5 text-[var(--mana-warn)] shrink-0 mt-0.5" />
            ) : (
              <XCircle className="w-3.5 h-3.5 text-red-400 shrink-0 mt-0.5" />
            )}
            <div className="min-w-0">
              <div className="font-medium text-[var(--mana-text)]">{chk.name}</div>
              <div className="text-[11px] text-[var(--mana-muted)] break-words">{chk.message}</div>
            </div>
          </div>
        ))}
      </div>

      {logs.length > 0 && (
        <div className="space-y-1">
          <div className="font-medium text-[var(--mana-muted)]">Recent Backend Logs</div>
          <pre className="p-2 rounded bg-[var(--mana-bg)] border border-[var(--mana-border)] font-mono text-[10px] max-h-40 overflow-auto whitespace-pre-wrap">
            {logs.slice(-40).join("\n")}
          </pre>
        </div>
      )}
    </div>
  );
}
