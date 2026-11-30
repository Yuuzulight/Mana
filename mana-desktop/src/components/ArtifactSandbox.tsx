import { useEffect, useMemo, useRef, useState } from "react";
import DOMPurify from "dompurify";
import mermaid from "mermaid";
import { buildCspWrappedHtml } from "../utils/artifactDetector";
import type { DetectedArtifact } from "../types/mana";

mermaid.initialize({
  startOnLoad: false,
  securityLevel: "strict",
  theme: "dark",
});

interface ArtifactSandboxProps {
  artifact: DetectedArtifact | null;
  showSource?: boolean;
  wrapLines?: boolean;
}

/**
 * Isolated Folio-compatible artifact renderer:
 * - Untrusted HTML runs ONLY inside <iframe sandbox="allow-scripts"> (NO allow-same-origin)
 *   with strict CSP blocking all network/IPC access (`connect-src 'none'`).
 * - Mermaid renders via securityLevel: 'strict' into sanitized SVG.
 * - All other code/text artifacts render safely escaped with optional line wrapping.
 */
export function ArtifactSandbox({
  artifact,
  showSource = false,
  wrapLines = true,
}: ArtifactSandboxProps) {
  const [mermaidSvg, setMermaidSvg] = useState<string | null>(null);
  const [mermaidErr, setMermaidErr] = useState<string | null>(null);
  const renderCounter = useRef(0);

  useEffect(() => {
    let cancelled = false;
    if (!artifact || artifact.language !== "mermaid" || showSource) {
      setMermaidSvg(null);
      setMermaidErr(null);
      return;
    }
    const id = `mana-mermaid-${++renderCounter.current}`;
    mermaid
      .render(id, artifact.content)
      .then(({ svg }) => {
        if (!cancelled) {
          setMermaidSvg(DOMPurify.sanitize(svg, { USE_PROFILES: { svg: true } }));
          setMermaidErr(null);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setMermaidSvg(null);
          setMermaidErr(err instanceof Error ? err.message : String(err));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [artifact, showSource]);

  const sandboxedSrcDoc = useMemo(() => {
    if (!artifact || artifact.language !== "html" || showSource) return "";
    // Interactive HTML runs inside opaque-origin sandbox="allow-scripts" (no allow-same-origin, no Tauri IPC)
    return buildCspWrappedHtml(artifact.content);
  }, [artifact, showSource]);

  if (!artifact) {
    return (
      <div className="flex items-center justify-center h-full text-sm text-[var(--mana-muted)] p-6">
        Select an artifact to inspect.
      </div>
    );
  }

  if (artifact.language === "mermaid" && !showSource) {
    if (mermaidSvg) {
      return (
        <div
          className="w-full h-full overflow-auto p-4 bg-[var(--mana-bg)]"
          dangerouslySetInnerHTML={{ __html: mermaidSvg }}
        />
      );
    }
    return (
      <div className="w-full h-full overflow-auto p-4 font-mono text-xs text-[var(--mana-text)]">
        {mermaidErr && (
          <div className="mb-2 text-[var(--mana-warn)]">
            Diagram fallback ({mermaidErr}):
          </div>
        )}
        <pre className={wrapLines ? "whitespace-pre-wrap" : "whitespace-pre"}>
          {artifact.content}
        </pre>
      </div>
    );
  }

  if (artifact.language === "html" && !showSource) {
    return (
      <iframe
        title={artifact.title}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        srcDoc={sandboxedSrcDoc}
        className="w-full h-full border-0 bg-white rounded"
      />
    );
  }

  return (
    <pre
      className={`w-full h-full overflow-auto p-4 text-xs font-mono text-[var(--mana-code-text)] bg-[var(--mana-bg)] ${
        wrapLines ? "whitespace-pre-wrap break-words" : "whitespace-pre"
      }`}
    >
      {artifact.content}
    </pre>
  );
}
