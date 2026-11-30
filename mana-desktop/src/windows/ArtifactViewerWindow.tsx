import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { ArtifactSandbox } from "../components/ArtifactSandbox";
import type { DetectedArtifact } from "../types/mana";

/**
 * Standalone Folio Artifact Viewer Window.
 * Runs under `artifact-viewer` capability (zero shell, fs, credential, or backend privileges).
 */
export default function ArtifactViewerWindow() {
  const [artifact, setArtifact] = useState<DetectedArtifact | null>(null);
  const [showSource, setShowSource] = useState(false);

  useEffect(() => {
    const unlistenPromise = listen<DetectedArtifact>("artifact-open", (ev) => {
      setArtifact(ev.payload);
      setShowSource(false);
    });
    return () => {
      void unlistenPromise.then((u) => u());
    };
  }, []);

  return (
    <div className="h-screen flex flex-col bg-[var(--mana-bg)] text-[var(--mana-text)] text-xs">
      <div className="px-4 py-2 border-b border-[var(--mana-border)] bg-[var(--mana-panel)] flex items-center justify-between">
        <span className="font-semibold">
          {artifact ? `${artifact.title} (${artifact.language} · v${artifact.versionIndex})` : "Mana Artifact Viewer"}
        </span>
        {artifact && (
          <button
            type="button"
            onClick={() => setShowSource((s) => !s)}
            className="px-2.5 py-1 rounded border border-[var(--mana-border)] bg-[var(--mana-panel2)]"
          >
            {showSource ? "View Rendered" : "View Source"}
          </button>
        )}
      </div>
      <div className="flex-1 min-h-0">
        <ArtifactSandbox artifact={artifact} showSource={showSource} wrapLines />
      </div>
    </div>
  );
}
