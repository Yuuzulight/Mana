import { useEffect } from "react";
import { Hand, MousePointer2, Pause, Play, ShieldCheck, Square, X } from "lucide-react";
import type { DesktopControlStatus } from "../types/mana";

interface DesktopControlBarProps {
  status: DesktopControlStatus | null;
  onToggleEnabled: (enabled: boolean) => void;
  onPause: () => void;
  onResume: () => void;
  onStop: () => void;
  onAllowApp?: (app: string) => void;
  onRevokeApp: (app: string) => void;
}

export function DesktopControlBar({
  status,
  onToggleEnabled,
  onPause,
  onResume,
  onStop,
  onAllowApp,
  onRevokeApp,
}: DesktopControlBarProps) {
  const enabled = Boolean(status?.enabled);
  const paused = Boolean(status?.paused);
  const activeApp = status?.activeApp || null;
  const allowedApps = status?.allowedApps ?? [];
  const recentCount = status?.recentActions?.length ?? 0;

  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onStop();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [enabled, onStop]);

  return (
    <div
      className="mx-3 mt-2 flex flex-wrap items-center gap-2 rounded-xl border border-[var(--mana-border)] bg-[var(--mana-panel2)] px-3 py-1.5 text-xs text-[var(--mana-text)]"
      role="region"
      aria-label="Desktop GUI control"
    >
      <button
        type="button"
        onClick={() => onToggleEnabled(!enabled)}
        className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 font-medium transition ${
          enabled
            ? "border-[var(--mana-accent)] bg-[var(--mana-accent)]/15 text-[var(--mana-accent)]"
            : "border-[var(--mana-border)] bg-[var(--mana-panel)] text-[var(--mana-muted)] hover:text-[var(--mana-text)]"
        }`}
        aria-pressed={enabled}
        title="Desktop GUI control is off by default and scoped to this chat session"
      >
        <MousePointer2 size={13} />
        <span>Desktop control: {enabled ? "On" : "Off"}</span>
      </button>

      {enabled && (
        <>
          <span
            className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
              paused
                ? "bg-amber-500/20 text-amber-300"
                : "bg-emerald-500/20 text-emerald-300"
            }`}
          >
            {paused
              ? `Paused (${status?.pauseReason === "user_input" ? "you took over" : status?.pauseReason || "paused"})`
              : "Active — Esc stops, input pauses"}
          </span>

          {activeApp && (
            <span className="inline-flex items-center gap-1 rounded-md border border-[var(--mana-border)] px-2 py-0.5 text-[var(--mana-muted)]">
              <ShieldCheck size={12} />
              <span>App: {activeApp}</span>
              {onAllowApp && !allowedApps.includes(activeApp) && (
                <button
                  type="button"
                  onClick={() => onAllowApp(activeApp)}
                  className="ml-1 text-[var(--mana-accent)] hover:underline"
                >
                  Allow app
                </button>
              )}
            </span>
          )}

          {paused ? (
            <button
              type="button"
              onClick={onResume}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--mana-border)] px-2 py-0.5 hover:bg-[var(--mana-panel)]"
            >
              <Play size={12} />
              <span>Resume</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={onPause}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--mana-border)] px-2 py-0.5 hover:bg-[var(--mana-panel)]"
            >
              <Pause size={12} />
              <span>Take over</span>
            </button>
          )}

          <button
            type="button"
            onClick={onStop}
            className="inline-flex items-center gap-1 rounded-lg border border-red-500/40 px-2 py-0.5 text-red-300 hover:bg-red-500/15"
            title="Stop desktop control immediately (Esc)"
          >
            <Square size={11} />
            <span>Esc Stop</span>
          </button>
        </>
      )}

      {allowedApps.length > 0 && (
        <div className="flex flex-wrap items-center gap-1">
          {allowedApps.map((app) => (
            <span
              key={app}
              className="inline-flex items-center gap-1 rounded-md bg-[var(--mana-panel)] border border-[var(--mana-border)] px-1.5 py-0.5 text-[11px]"
            >
              <Hand size={10} className="text-[var(--mana-accent)]" />
              <span>{app}</span>
              <button
                type="button"
                onClick={() => onRevokeApp(app)}
                aria-label={`Revoke ${app}`}
                className="text-[var(--mana-muted)] hover:text-[var(--mana-text)]"
              >
                <X size={11} />
              </button>
            </span>
          ))}
        </div>
      )}

      {recentCount > 0 && (
        <span className="ml-auto text-[11px] text-[var(--mana-muted)]">
          {recentCount} action{recentCount === 1 ? "" : "s"} logged
        </span>
      )}
    </div>
  );
}
