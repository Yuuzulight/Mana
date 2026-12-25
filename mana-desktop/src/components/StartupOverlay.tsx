import { outerRadius } from "../utils/craft";
import { CheckCircle2, Loader2, AlertTriangle } from "lucide-react";
import type { ServiceRowStatus } from "../types/mana";

interface StartupOverlayProps {
  services: ServiceRowStatus[];
  onDismiss: () => void;
}

export function StartupOverlay({ services, onDismiss }: StartupOverlayProps) {
  const allDone = services.every((s) => s.status !== "starting");

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm p-4">
      <div style={{ borderRadius: outerRadius(8, 20) }} className="w-full max-w-md border border-[var(--mana-border)] bg-[var(--mana-panel)] p-5 shadow-2xl space-y-4">
        <div>
          <h2 className="text-base font-semibold text-[var(--mana-text)]">Starting Mana Services</h2>
          <p className="text-xs text-[var(--mana-muted)] mt-0.5">
            Local AI backend, memory index, and hardware accelerators stay strictly on your device.
          </p>
        </div>

        <div className="space-y-2">
          {services.map((svc) => (
            <div
              key={svc.key}
              className="flex items-center justify-between px-3 py-2 rounded-lg bg-[var(--mana-panel2)] border border-[var(--mana-border)] text-xs"
            >
              <div className="flex items-center gap-2">
                {svc.status === "starting" ? (
                  <Loader2 className="w-4 h-4 animate-spin text-[var(--mana-accent)]" />
                ) : svc.status === "ready" || svc.status === "external" ? (
                  <CheckCircle2 className="w-4 h-4 text-[var(--mana-green)]" />
                ) : (
                  <AlertTriangle className="w-4 h-4 text-[var(--mana-warn)]" />
                )}
                <span className="font-medium text-[var(--mana-text)]">{svc.label}</span>
              </div>
              <span className="text-[var(--mana-muted)] capitalize">{svc.detail || svc.status}</span>
            </div>
          ))}
        </div>

        <div className="flex justify-end">
          <button
            type="button"
            onClick={onDismiss}
            className="px-3 py-1.5 rounded-lg text-xs font-medium bg-[var(--mana-accent)] text-white hover:opacity-90"
          >
            {allDone ? "Continue" : "Hide & Continue in Background"}
          </button>
        </div>
      </div>
    </div>
  );
}
