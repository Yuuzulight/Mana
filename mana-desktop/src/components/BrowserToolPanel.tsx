import { ArcanaPanel, safeLink } from "./ArcanaPanel";
import { useEffect, useState } from "react";
import { Globe, Hand, Square, FileText, ExternalLink, ArrowLeft } from "lucide-react";
import type { ManaBackendClient } from "../api/backendClient";
import type { BrowserAutomationActivity } from "../types/mana";

interface BrowserToolPanelProps {
  client: ManaBackendClient;
}

/**
 * Arcana Browser Automation Rail Tool:
 * Mirrors BrowserTool.cs + ReaderView.cs: live screenshot, Take Over / Done
 * interactive pointer & keyboard forwarding, Stop, Test Report, and turn pages reader.
 */
export function BrowserToolPanel({ client }: BrowserToolPanelProps) {
  const [activity, setActivity] = useState<BrowserAutomationActivity | null>(null);
  const [takingOver, setTakingOver] = useState(false);
  const [readerText, setReaderText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    const poll = async () => {
      try {
        const res = await client.getBrowserActivity();
        if (active) {
          setActivity(res);
          setTakingOver(Boolean(res.takeOver?.active ?? res.manualControl));
          setError(null);
        }
      } catch (e) {
        if (active) setError(e instanceof Error ? e.message : "Arcana unreachable");
      }
    };
    void poll();
    const timer = setInterval(() => void poll(), 1500);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [client]);

  const handleToggleTakeOver = async () => {
    try {
      if (takingOver) {
        await client.handBackBrowser();
        setTakingOver(false);
      } else {
        const status = await client.takeOverBrowser();
        setTakingOver(status.active);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to switch control");
    }
  };

  const handleCanvasClick = async (e: React.MouseEvent<HTMLImageElement>) => {
    if (!takingOver || !activity?.manualControl || !activity.viewport) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const x = Math.round(((e.clientX - rect.left) / rect.width) * activity.viewport.width);
    const y = Math.round(((e.clientY - rect.top) / rect.height) * activity.viewport.height);
    await client.sendBrowserInput({
      action: "click",
      x,
      y,
      button: e.button === 2 ? "right" : "left",
    });
  };

  const handleLoadReport = async () => {
    try {
      const report = await client.getBrowserSiteTest();
      setReaderText(JSON.stringify(report, null, 2));
    } catch (e) {
      setReaderText(`No site test report available yet (${e instanceof Error ? e.message : ""})`);
    }
  };

  if (readerText !== null) {
    return (
      <div className="flex flex-col h-full p-3 space-y-2 text-xs">
        <div className="flex items-center justify-between pb-2 border-b border-[var(--mana-border)]">
          <button
            type="button"
            onClick={() => setReaderText(null)}
            className="flex items-center gap-1 text-[var(--mana-accent)] hover:underline"
          >
            <ArrowLeft className="w-3.5 h-3.5" /> Back to Arcana
          </button>
          <span className="text-[var(--mana-muted)]">Site Test / Reader</span>
        </div>
        <pre className="flex-1 overflow-auto p-2 rounded bg-[var(--mana-bg)] font-mono text-[11px] whitespace-pre-wrap">
          {readerText}
        </pre>
      </div>
    );
  }

  return (
    <div className="flex flex-col h-full p-3 space-y-3 text-xs">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-1.5 font-semibold text-[var(--mana-text)]">
          <Globe className="w-4 h-4 text-[var(--mana-accent)]" />
          <span>Arcana Browser</span>
        </div>
        <span className="px-2 py-0.5 rounded-full bg-[var(--mana-panel2)] text-[10px] text-[var(--mana-muted)]">
          {activity?.active ? (takingOver ? "Manual Take-Over" : "Active") : "Idle"}
        </span>
      </div>

      {error && <div className="text-[var(--mana-warn)] text-[11px]">{error}</div>}

      <div className="space-y-1">
        <div className="font-medium truncate text-[var(--mana-text)]">
          {activity?.title || "No active browser session"}
        </div>
        <div className="truncate text-[11px] text-[var(--mana-muted)]">
          {activity?.url || "about:blank"}
        </div>
      </div>

      <div className="relative rounded-lg border border-[var(--mana-border)] bg-[var(--mana-bg)] h-44 flex items-center justify-center overflow-hidden">
        {activity?.screenshotDataUrl ? (
          <img
            src={activity.screenshotDataUrl}
            alt="Arcana browser view"
            onClick={(e) => void handleCanvasClick(e)}
            className={`w-full h-full object-contain ${takingOver ? "cursor-crosshair" : ""}`}
          />
        ) : (
          <span className="text-[var(--mana-muted)]">Waiting for Arcana frame...</span>
        )}
      </div>

      {activity?.blockedUrl && safeLink(activity.blockedUrl) && (
        <div className="flex items-center justify-between p-2 rounded bg-[var(--mana-panel2)] border border-[var(--mana-border)]">
          <span className="truncate text-[11px]">Blocked/ad-gated: {activity.blockedUrl}</span>
          <a
            href={activity.blockedUrl}
            target="_blank"
            rel="noreferrer"
            className="flex items-center gap-1 text-[var(--mana-accent)] shrink-0 ml-2"
          >
            Open <ExternalLink className="w-3 h-3" />
          </a>
        </div>
      )}

      <div className="flex-1 min-h-0 overflow-y-auto space-y-1">
        <ArcanaPanel client={client} />
        <div className="text-[11px] font-medium text-[var(--mana-muted)]">Recent Steps</div>
        {(activity?.steps ?? []).slice(-8).map((s, idx) => (
          <div
            key={idx}
            className="px-2 py-1 rounded bg-[var(--mana-panel2)] text-[11px] text-[var(--mana-text)] truncate"
          >
            {s}
          </div>
        ))}
      </div>

      <div className="flex flex-wrap gap-1.5 pt-2 border-t border-[var(--mana-border)]">
        <button
          type="button"
          onClick={() => void handleToggleTakeOver()}
          className="flex items-center gap-1 px-2.5 py-1.5 rounded bg-[var(--mana-panel2)] border border-[var(--mana-border)] hover:border-[var(--mana-accent)]"
        >
          <Hand className="w-3.5 h-3.5" />
          {takingOver ? "Done" : "Take over"}
        </button>
        <button
          type="button"
          onClick={() => void handleLoadReport()}
          className="flex items-center gap-1 px-2.5 py-1.5 rounded bg-[var(--mana-panel2)] border border-[var(--mana-border)] hover:border-[var(--mana-accent)]"
        >
          <FileText className="w-3.5 h-3.5" />
          Test report
        </button>
        <button
          type="button"
          onClick={() => void client.stopBrowserAutomation()}
          className="ml-auto flex items-center gap-1 px-2.5 py-1.5 rounded bg-red-500/15 text-red-400 border border-red-500/30 hover:bg-red-500/25"
        >
          <Square className="w-3.5 h-3.5" />
          Stop
        </button>
      </div>
    </div>
  );
}
