import { useState } from "react";
import { Code2, ExternalLink, Download, Maximize2 } from "lucide-react";
import { ArtifactSandbox } from "./ArtifactSandbox";
import { openArtifactViewer } from "../api/tauriBridge";
import type { DetectedArtifact } from "../types/mana";

interface ArtifactsPanelProps {
  artifacts: DetectedArtifact[];
  selectedId: string | null;
  onSelect: (id: string) => void;
}

export function ArtifactsPanel({ artifacts, selectedId, onSelect }: ArtifactsPanelProps) {
  const [showSource, setShowSource] = useState(false);
  const [wrapLines, setWrapLines] = useState(true);

  const selected = artifacts.find((a) => a.id === selectedId) ?? artifacts[artifacts.length - 1] ?? null;

  const handleSave = () => {
    if (!selected) return;
    const ext = selected.language === "html" ? "html" : selected.language === "mermaid" ? "mmd" : "txt";
    const blob = new Blob([selected.content], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `artifact-v${selected.versionIndex}.${ext}`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="flex flex-col h-full text-xs">
      <div className="p-2.5 border-b border-[var(--mana-border)] flex items-center justify-between gap-2">
        <span className="font-semibold text-[var(--mana-text)]">Artifacts ({artifacts.length})</span>
        {selected && (
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => setShowSource((s) => !s)}
              className={`p-1 rounded border ${showSource ? "border-[var(--mana-accent)] text-[var(--mana-accent)]" : "border-[var(--mana-border)] text-[var(--mana-muted)]"}`}
              title="Toggle Source"
            >
              <Code2 className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={handleSave}
              className="p-1 rounded border border-[var(--mana-border)] text-[var(--mana-muted)] hover:text-[var(--mana-text)]"
              title="Save As"
            >
              <Download className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => void openArtifactViewer(selected)}
              className="p-1 rounded border border-[var(--mana-border)] text-[var(--mana-muted)] hover:text-[var(--mana-text)]"
              title="Open in Standalone Viewer"
            >
              <Maximize2 className="w-3.5 h-3.5" />
            </button>
          </div>
        )}
      </div>

      {artifacts.length > 0 && (
        <div className="flex gap-1 overflow-x-auto p-2 border-b border-[var(--mana-border)] bg-[var(--mana-panel2)]">
          {artifacts.map((art) => {
            const active = selected?.id === art.id;
            return (
              <button
                key={art.id}
                type="button"
                onClick={() => onSelect(art.id)}
                className={`px-2 py-1 rounded shrink-0 border text-[11px] ${
                  active
                    ? "bg-[var(--mana-accent)] text-white border-[var(--mana-accent)]"
                    : "bg-[var(--mana-panel)] text-[var(--mana-text)] border-[var(--mana-border)]"
                }`}
              >
                {art.title} v{art.versionIndex}
              </button>
            );
          })}
        </div>
      )}

      {(showSource || (selected && selected.language !== "html" && selected.language !== "mermaid")) && (
        <label className="flex items-center gap-2 px-3 py-1.5 border-b border-[var(--mana-border)] text-[11px] text-[var(--mana-muted)]">
          <input
            type="checkbox"
            checked={wrapLines}
            onChange={(e) => setWrapLines(e.target.checked)}
          />
          Wrap long lines
        </label>
      )}

      <div className="flex-1 min-h-0 overflow-hidden">
        <ArtifactSandbox artifact={selected} showSource={showSource} wrapLines={wrapLines} />
      </div>

      {selected?.language === "html" && (
        <div className="px-3 py-1.5 border-t border-[var(--mana-border)] flex items-center justify-between text-[11px] text-[var(--mana-muted)]">
          <span>Sandboxed opaque-origin iframe (network &amp; IPC blocked)</span>
          <button
            type="button"
            onClick={handleSave}
            className="flex items-center gap-1 text-[var(--mana-accent)] hover:underline"
          >
            Export <ExternalLink className="w-3 h-3" />
          </button>
        </div>
      )}
    </div>
  );
}
