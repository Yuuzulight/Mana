import { outerRadius } from "../utils/craft";
import { HoldAction } from "./HoldAction";
import { useEffect, useRef, useState } from "react";
import { Brain, Sparkles, Search, Archive, RefreshCw, Lock, Globe, Radio } from "lucide-react";
import type { ManaBackendClient } from "../api/backendClient";
import type { MemoryScopeMode, MemoryScopeStatus, MemoryVisibility } from "../types/mana";

// #1596: how often the panel re-reads the memory scope, so the indicator
// follows OBS starting or stopping without a manual refresh.
const SCOPE_POLL_MS = 5000;

const SCOPE_MODES: { mode: MemoryScopeMode; label: string; title: string }[] = [
  { mode: "auto", label: "Auto", title: "Stream-safe while OBS or other capture software is running" },
  { mode: "public", label: "On", title: "Stream-safe until you switch it back" },
  { mode: "private", label: "Off", title: "Never stream-safe (until new capture software starts)" },
];

interface MemoryAndResearchPanelProps {
  client: ManaBackendClient;
  mode: "memory" | "research";
}

function factIdentity(f: Record<string, unknown>) {
  return String(f.id ?? JSON.stringify([f.key, f.createdAt, f.text ?? f.value]));
}

export function MemoryAndResearchPanel({ client, mode }: MemoryAndResearchPanelProps) {
  const [facts, setFacts] = useState<Record<string, unknown>[]>([]);
  const [factFilter, setFactFilter] = useState("");
  const [graphSummary, setGraphSummary] = useState<{ nodes: number; edges: number } | null>(null);
  const [researchTopic, setResearchTopic] = useState("");
  const [researchStatus, setResearchStatus] = useState<string | null>(null);
  const [dreamStatus, setDreamStatus] = useState<string | null>(null);
  const [scope, setScope] = useState<MemoryScopeStatus | null>(null);
  const [scopeError, setScopeError] = useState<string | null>(null);

  const scopeRequest = useRef(0);
  const changingScope = useRef(false);
  const pendingRead = useRef<number | null>(null);
  const cancelRead = () => {
    ++scopeRequest.current;
    if (pendingRead.current !== null) window.clearTimeout(pendingRead.current);
    pendingRead.current = null;
  };

  const loadScope = async () => {
    if (changingScope.current || pendingRead.current !== null) return;
    const request = ++scopeRequest.current;
    let expired = false;
    // Mask on the first missed deadline. Keep listening for a late public
    // result, but only a fresh read can restore private content.
    pendingRead.current = window.setTimeout(() => {
      expired = true;
      setScope(null);
      setScopeError("Memory scope check timed out");
      // Release a hung read so that a later tick can recover.
      pendingRead.current = window.setTimeout(cancelRead, 2 * SCOPE_POLL_MS);
    }, SCOPE_POLL_MS);
    try {
      const status = await client.getMemoryScope();
      if (request !== scopeRequest.current || (expired && status.scope !== "public")) return;
      setScope(status);
      setScopeError(null);
    } catch (e) {
      if (request !== scopeRequest.current) return;
      setScopeError(e instanceof Error ? e.message : "Couldn't read the memory scope");
    } finally {
      if (request === scopeRequest.current) cancelRead();
    }
  };

  const chooseScopeMode = async (next: MemoryScopeMode) => {
    if (changingScope.current) return;
    changingScope.current = true;
    cancelRead();
    setScope(null);
    try {
      setScope(await client.setMemoryScopeMode(next));
      setScopeError(null);
    } catch (e) {
      setScopeError(e instanceof Error ? e.message : "Couldn't change the memory scope");
    } finally {
      changingScope.current = false;
    }
  };

  const setVisibility = async (key: string, visibility: MemoryVisibility) => {
    try {
      await client.setMemoryFactVisibility(key, visibility);
      await loadMemory();
    } catch {
      // the list refresh below shows the fact as it still is
    }
  };

  const memoryRead = useRef(0);
  const loadMemory = async () => {
    const request = ++memoryRead.current;
    try {
      const [f, g] = await Promise.allSettled([client.getMemoryFacts(), client.getMemoryGraph()]);
      if (request !== memoryRead.current) return;
      if (f.status === "fulfilled") {
        setFacts((f.value.facts ?? []).filter(fact =>
          fact.status !== "archived" && fact.status !== "stale" && !fact.invalidatedAt && fact.key
        ));
      }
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

  useEffect(() => {
    if (mode !== "memory") return;
    void loadScope();
    const timer = window.setInterval(() => void loadScope(), SCOPE_POLL_MS);
    return () => {
      window.clearInterval(timer);
      cancelRead();
    };
  }, [mode, client]);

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

  // While stream-safe is on, a private fact's key and text are hidden here
  // too -- the panel itself may be on screen -- and search can't find them.
  const streamSafe = scope?.scope === "public";
  const isPrivate = (f: Record<string, unknown>) => f.visibility !== "public";
  const hidden = (f: Record<string, unknown>) => (scope?.scope !== "private" || Boolean(scopeError)) && isPrivate(f);
  const filteredFacts = facts.filter((f) => {
    if (hidden(f)) return !factFilter;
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

      <div
        className={`flex items-center justify-between gap-2 p-2 rounded-lg border ${
          streamSafe
            ? "bg-[var(--mana-warn)]/10 border-[var(--mana-warn)]/40"
            : "bg-[var(--mana-panel2)] border-[var(--mana-border)]"
        }`}
      >
        <div className="min-w-0" title={scope?.reasons.join(", ") || undefined}>
          <div className="flex items-center gap-1.5 font-medium text-[var(--mana-text)]">
            {streamSafe ? (
              <Radio className="w-3.5 h-3.5 text-[var(--mana-warn)]" />
            ) : (
              <Lock className="w-3.5 h-3.5 text-[var(--mana-muted)]" />
            )}
            <span>{scope && !scopeError ? (streamSafe ? "Stream-safe: public memory only" : "Private: all memory") : "Memory scope: —"}</span>
          </div>
          <div className="text-[11px] text-[var(--mana-muted)] truncate">
            {scopeError ?? (scope?.reasons.length ? scope.reasons.join(", ") : "Private facts stay out of replies while stream-safe is on")}
          </div>
        </div>
        <div className="flex shrink-0 rounded border border-[var(--mana-border)] overflow-hidden" role="group" aria-label="Stream-safe mode">
          {SCOPE_MODES.map(({ mode: m, label, title }) => (
            <button
              key={m}
              type="button"
              title={title}
              aria-pressed={scope?.mode === m}
              onClick={() => void chooseScopeMode(m)}
              className={`px-2 py-0.5 text-[11px] ${
                scope?.mode === m
                  ? "bg-[var(--mana-accent)] text-white"
                  : "text-[var(--mana-muted)] hover:bg-[var(--mana-panel2)]"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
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
        {filteredFacts.map((f) => {
          const key = String(f.key);
          // An archived key can be reassigned. Never carry a hold across fact identities.
          const identity = factIdentity(f);
          const version = f.archiveVersion;
          if (hidden(f)) {
            return (
              <div
                key={key}
                className="flex items-center gap-1.5 p-2 rounded bg-[var(--mana-panel2)] border border-[var(--mana-border)] text-[11px] text-[var(--mana-muted)]"
              >
                <Lock className="w-3 h-3" /> Private fact, hidden while stream-safe is on
              </div>
            );
          }
          const factPrivate = isPrivate(f);
          return (
            <div
              key={identity} data-removable
              style={{ borderRadius: outerRadius(4, 8) }}
              className="p-2 bg-[var(--mana-panel2)] border border-[var(--mana-border)] space-y-1"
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
                    onClick={() => void setVisibility(key, factPrivate ? "public" : "private")}
                    className="text-[var(--mana-muted)] hover:text-[var(--mana-text)]"
                    title={factPrivate ? "Private: hidden while stream-safe is on. Click to make public" : "Public: can come up while stream-safe is on. Click to make private"}
                    aria-label={factPrivate ? "Make fact public" : "Make fact private"}
                  >
                    {factPrivate ? <Lock className="w-3.5 h-3.5" /> : <Globe className="w-3.5 h-3.5" />}
                  </button>
                  {typeof version === "string" && version && (
                    <HoldAction key={version} label="Archive fact"
                      perform={async () => {
                        try {
                          await client.archiveMemoryFact(key, version);
                        } catch (error) {
                          // A conflict may mean another client replaced the displayed fact.
                          await loadMemory();
                          throw error;
                        }
                      }}
                      refresh={async () => {
                        setFacts(current => current.filter(item => factIdentity(item) !== identity));
                        await loadMemory();
                      }}>
                      <Archive className="w-3.5 h-3.5" />
                    </HoldAction>
                  )}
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
