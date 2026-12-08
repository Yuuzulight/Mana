import { useEffect, useRef, useState } from "react";
import { Globe, Hand, Square, FileText, ExternalLink, ArrowLeft } from "lucide-react";
import type { ManaBackendClient } from "../api/backendClient";
import type { BrowserAutomationActivity, BrowserManualFrame } from "../types/mana";
import { arcanaImageSource, type PreviewPoint } from "../utils/arcanaPreview";
import { ArcanaPreview } from "./ArcanaPreview";

interface BrowserToolPanelProps {
  client: ManaBackendClient;
  onAttachImage?: (file: File) => void;
  attachmentDisabled?: boolean;
}

export function BrowserToolPanel({ client, onAttachImage, attachmentDisabled = false }: BrowserToolPanelProps) {
  const [activity, setActivity] = useState<BrowserAutomationActivity | null>(null);
  const [manualToken, setManualToken] = useState<string | null>(null);
  const [manualFrame, setManualFrame] = useState<BrowserManualFrame | null>(null);
  const [switching, setSwitching] = useState(false);
  const [readerText, setReaderText] = useState<string | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const ownedToken = useRef<string | null>(null);
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      const token = ownedToken.current;
      ownedToken.current = null;
      if (token) void client.handBackBrowser(token).catch(() => {});
    };
  }, [client]);

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const [status, frame] = await Promise.all([
          client.getBrowserActivity(),
          manualToken ? client.getBrowserManualFrame(manualToken) : null,
        ]);
        if (active) {
          setActivity(status);
          setManualFrame(frame);
          setPollError(null);
        }
      } catch (e) {
        if (active) {
          const message = e instanceof Error ? e.message : "Arcana unreachable";
          if (manualToken && message === "Manual browser control is no longer active") {
            ownedToken.current = null;
            setManualToken(null);
            setManualFrame(null);
          }
          setPollError(message);
        }
      } finally {
        if (active) timer = setTimeout(() => void poll(), 1500);
      }
    };
    void poll();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [client, manualToken]);

  const handleToggleTakeOver = async () => {
    setSwitching(true);
    setActionError(null);
    try {
      if (manualToken) {
        await client.handBackBrowser(manualToken);
        ownedToken.current = null;
        setManualToken(null);
        setManualFrame(null);
      } else {
        const { token } = await client.takeOverBrowser();
        if (!mounted.current) {
          void client.handBackBrowser(token).catch(() => {});
          return;
        }
        ownedToken.current = token;
        setManualToken(token);
      }
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "Failed to switch control");
    } finally {
      setSwitching(false);
    }
  };

  const handlePageClick = async (point: PreviewPoint, button: "left" | "right") => {
    if (!manualToken || !manualFrame) return;
    const x = Math.min(Math.floor(point.x * manualFrame.width), manualFrame.width - 1);
    const y = Math.min(Math.floor(point.y * manualFrame.height), manualFrame.height - 1);
    try {
      await client.sendBrowserInput(manualToken, { action: "click", x, y, button });
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "Could not click the Arcana page.");
    }
  };

  const handleStop = async () => {
    setSwitching(true);
    setActionError(null);
    try {
      await client.stopBrowserAutomation();
      ownedToken.current = null;
      setManualToken(null);
      setManualFrame(null);
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "Could not stop Arcana.");
    } finally {
      setSwitching(false);
    }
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

  const source = arcanaImageSource(manualToken ? manualFrame?.image : activity?.screenshot?.base64);
  const externallyControlled = !manualToken && activity?.takeOver.active;
  const error = actionError ?? pollError;

  return (
    <div className="flex flex-col h-full p-3 space-y-3 text-xs">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-1.5 font-semibold text-[var(--mana-text)]">
          <Globe className="w-4 h-4 text-[var(--mana-accent)]" />
          <span>Arcana Browser</span>
        </div>
        <span className="px-2 py-0.5 rounded-full bg-[var(--mana-panel2)] text-[10px] text-[var(--mana-muted)]">
          {manualToken || externallyControlled ? "Manual Take-Over" : activity?.page ? "Preview" : "Idle"}
        </span>
      </div>

      {error && <div role="alert" className="text-[var(--mana-warn)] text-[11px]">{error}</div>}

      <div className="space-y-1">
        <div className="font-medium truncate text-[var(--mana-text)]">
          {activity?.page?.title || "No active browser session"}
        </div>
        <div className="truncate text-[11px] text-[var(--mana-muted)]">
          {manualFrame?.url || activity?.page?.url || "about:blank"}
        </div>
      </div>

      <ArcanaPreview
        source={source}
        onPageClick={manualToken && manualFrame && !switching ? (point, button) => void handlePageClick(point, button) : undefined}
        onAttachImage={onAttachImage}
        disabled={attachmentDisabled}
      />

      {activity?.blocked && (
        <div className="flex items-center justify-between p-2 rounded bg-[var(--mana-panel2)] border border-[var(--mana-border)]">
          <span className="truncate text-[11px]">Blocked/ad-gated: {activity.blocked.url}</span>
          <a
            href={activity.blocked.url}
            target="_blank"
            rel="noreferrer"
            className="flex items-center gap-1 text-[var(--mana-accent)] shrink-0 ml-2"
          >
            Open <ExternalLink className="w-3 h-3" />
          </a>
        </div>
      )}

      <div className="flex-1 min-h-0 overflow-y-auto space-y-1">
        <div className="text-[11px] font-medium text-[var(--mana-muted)]">Recent Steps</div>
        {(activity?.log ?? []).slice(-8).map((entry, idx) => (
          <div
            key={idx}
            className="px-2 py-1 rounded bg-[var(--mana-panel2)] text-[11px] text-[var(--mana-text)] truncate"
          >
            {entry.summary}
          </div>
        ))}
      </div>

      <div className="flex flex-wrap gap-1.5 pt-2 border-t border-[var(--mana-border)]">
        <button
          type="button"
          onClick={() => void handleToggleTakeOver()}
          disabled={switching || Boolean(externallyControlled)}
          className="flex items-center gap-1 px-2.5 py-1.5 rounded bg-[var(--mana-panel2)] border border-[var(--mana-border)] hover:border-[var(--mana-accent)] disabled:opacity-50"
        >
          <Hand className="w-3.5 h-3.5" />
          {manualToken ? "Done" : "Take over"}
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
          onClick={() => void handleStop()}
          disabled={switching}
          className="ml-auto flex items-center gap-1 px-2.5 py-1.5 rounded bg-red-500/15 text-red-400 border border-red-500/30 hover:bg-red-500/25 disabled:opacity-50"
        >
          <Square className="w-3.5 h-3.5" />
          Stop
        </button>
      </div>
    </div>
  );
}
