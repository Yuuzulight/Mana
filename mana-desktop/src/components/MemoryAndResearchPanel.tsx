import { useEffect, useState } from "react";
import { Brain, Sparkles, Search, Archive, RefreshCw } from "lucide-react";
import type { ManaBackendClient } from "../api/backendClient";

interface MemoryAndResearchPanelProps {
  client: ManaBackendClient;
  mode: "memory" | "research";
}

export function MemoryAndResearchPanel({ client, mode }: MemoryAndResearchPanelProps) {
  const [facts, setFacts] = useState<Record<string, unknown>[]>([]);
  const [factFilter, setFactFilter] = useState("");
  const [graphSummary, setGraphSummary] = useState<{ nodes: number; edges: number } | null>(null);
  const [researchTopic, setResearchTopic] = useState("");
  const [researchStatus, setResearchStatus] = useState<string | null>(null);
  const [dreamStatus, setDreamStatus] = useState<string | null>(null);

  const loadMemory = async () => {
    try {
      const [f, g] = await Promise.allSettled([client.getMemoryFacts(), client.getMemoryGraph()]);
      if (f.status === "fulfilled") setFacts(f.value.facts ?? []);
      if (g.status === "fulfilled") {
        setGraphSummary({
          nodes: g.value.nodes?.length ?? 0,
          edges: g.value.edges?.length ?? 0,
        });
      }
    } catch {
      // ignore if backend offline
    }
  };

  useEffect(() => {
    if (mode === "memory") void loadMemory();
  }, [mode]);

  if (mode === "research") {
    const startResearch = async () => {
      if (!researchTopic.trim()) return;
      setResearchStatus("Starting Deep Research...");
      try {
        const res = await client.startDeepResearch(researchTopic.trim());
        setResearchStatus(`Started job: ${JSON.stringify(res)}`);
      } catch (e) {
        setResearchStatus(e instanceof Error ? e.message : "Failed to start research");
      }
    };

    return (
      <div className="flex flex-col h-full p-3 space-y-3 text-xs">
        <div className="flex items-center gap-1.5 font-semibold text-[var(--mana-text)]">
          <Search className="w-4 h-4 text-[var(--mana-accent)]" />
          <span>Deep Research</span>
        </div>
        <p className="text-[11px] text-[var(--mana-muted)]">
          Multi-step, multi-source local/web research with gap reflection and cited report output.
        </p>
        <textarea
          value={researchTopic}
          onChange={(e) => setResearchTopic(e.target.value)}
          placeholder="Research question or topic..."
          rows={3}
          className="w-full p-2 rounded-lg bg-[var(--mana-bg)] border border-[var(--mana-border)] text-[var(--mana-text)]"
        />
        <button
          type="button"
          onClick={() => void startResearch()}
          className="px-3 py-1.5 rounded-lg bg-[var(--mana-accent)] text-white font-medium hover:opacity-90"
        >
          Start Deep Research
        </button>
        {researchStatus && (
          <div className="p-2 rounded bg-[var(--mana-panel2)] border border-[var(--mana-border)] text-[11px] break-words">
            {researchStatus}
          </div>
        )}
      </div>
    );
  }

  const filteredFacts = facts.filter((f) => {
    const hay = `${String(f.key ?? "")} ${String(f.text ?? f.value ?? "")}`.toLowerCase();
    return hay.includes(factFilter.toLowerCase());
  });

  return (
    <div className="flex flex-col h-full p-3 space-y-3 text-xs">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-1.5 font-semibold text-[var(--mana-text)]">
          <Brain className="w-4 h-4 text-[var(--mana-accent)]" />
          <span>Memory &amp; Dream Mode</span>
        </div>
        <button
          type="button"
          onClick={() => void loadMemory()}
          className="p-1 rounded hover:bg-[var(--mana-panel2)]"
          title="Refresh memory"
        >
          <RefreshCw className="w-3.5 h-3.5" />
        </button>
      </div>

      <div className="flex items-center justify-between gap-2 p-2 rounded-lg bg-[var(--mana-panel2)] border border-[var(--mana-border)]">
        <div>
          <div className="font-medium text-[var(--mana-text)]">
            Hebbian Graph: {graphSummary ? `${graphSummary.nodes} nodes · ${graphSummary.edges} edges` : "—"}
          </div>
          <div className="text-[11px] text-[var(--mana-muted)]">
            {dreamStatus || "SLEEP nightly consolidation & Vault sync ready"}
          </div>
        </div>
        <button
          type="button"
          onClick={async () => {
            setDreamStatus("Running consolidation...");
            try {
              await client.triggerMemoryMaintenance();
              setDreamStatus("Consolidation complete.");
              await loadMemory();
            } catch (e) {
              setDreamStatus(e instanceof Error ? e.message : "Failed");
            }
          }}
          className="flex items-center gap-1 px-2 py-1 rounded bg-[var(--mana-accent)] text-white shrink-0"
        >
          <Sparkles className="w-3 h-3" /> Consolidate
        </button>
      </div>

      <input
        type="text"
        value={factFilter}
        onChange={(e) => setFactFilter(e.target.value)}
        placeholder="Search remembered facts..."
        className="w-full px-2.5 py-1.5 rounded-lg bg-[var(--mana-bg)] border border-[var(--mana-border)] text-[var(--mana-text)]"
      />

      <div className="flex-1 overflow-y-auto space-y-1.5">
        {filteredFacts.map((f, idx) => {
          const key = String(f.key ?? idx);
          return (
            <div
              key={key}
              className="p-2 rounded bg-[var(--mana-panel2)] border border-[var(--mana-border)] space-y-1"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-mono text-[11px] text-[var(--mana-accent)] truncate">{key}</span>
                <div className="flex items-center gap-1.5">
                  {Boolean(f.unverifiedSource) && (
                    <span className="px-1.5 py-0.5 rounded bg-[var(--mana-warn)]/20 text-[var(--mana-warn)] text-[10px]">
                      unverified
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={async () => {
                      await client.archiveMemoryFact(key);
                      await loadMemory();
                    }}
                    className="text-[var(--mana-muted)] hover:text-[var(--mana-text)]"
                    title="Archive fact"
                  >
                    <Archive className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
              <div className="text-[11px] text-[var(--mana-text)] break-words">
                {String(f.text ?? f.value ?? "")}
              </div>
            </div>
          );
        })}
        {filteredFacts.length === 0 && (
          <div className="text-[var(--mana-muted)] text-center py-4">No memory facts found.</div>
        )}
      </div>
    </div>
  );
}
