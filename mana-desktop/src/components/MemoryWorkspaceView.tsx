import { useEffect, useState } from "react";
import { Folder, RefreshCw } from "lucide-react";
import type { ManaBackendClient } from "../api/backendClient";
import type { MemoryWorkspace } from "../types/memoryWorkspace";

type Section = "memory" | "skills" | "hypotheses";

const SECTIONS = [
  { id: "memory", label: "Facts" },
  { id: "skills", label: "Skills" },
  { id: "hypotheses", label: "Hypotheses" },
] as const;

interface Props {
  client: ManaBackendClient;
  privateScope: boolean;
  onConfirm: () => Promise<void>;
}

export function MemoryWorkspaceView({ client, privateScope, onConfirm }: Props) {
  const [workspace, setWorkspace] = useState<MemoryWorkspace | null>(null);
  const [section, setSection] = useState<Section>("memory");
  const [folder, setFolder] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [skill, setSkill] = useState<{ name: string; body: string } | null>(null);

  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        const data = await client.getMemoryWorkspace();
        if (active) setWorkspace(data);
      } catch {
        if (active) setWorkspace(null);
      }
    };
    void load();
    return () => { active = false; };
  }, [client, privateScope, revision]);

  useEffect(() => {
    if (!privateScope) setSkill(null);
  }, [privateScope]);

  if (!workspace) return null;
  const showPrivate = privateScope && !workspace.publicScope;
  const folders = section === "hypotheses" ? [] : workspace.folders[section]
    .map(group => ({ ...group, entries: group.entries.filter(entry => showPrivate || entry.visibility === "public") }))
    .filter(group => group.entries.length > 0);
  const hypotheses = workspace.hypotheses.filter(hypothesis => showPrivate || hypothesis.alternatives.every(alternative =>
    alternative.evidence.every(source => source.visibility === "public")));
  const entries = folders.find(group => group.category === folder)?.entries;

  async function previewSkill(name: string) {
    setBusy(true);
    setError(null);
    setSkill(null);
    try {
      setSkill(await client.getMemoryWorkspaceSkill(name));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't open the skill");
    } finally {
      setBusy(false);
    }
  }

  async function confirm(id: string) {
    setBusy(true);
    setError(null);
    try {
      await client.confirmMemoryInference(id);
      setWorkspace(previous => previous ? { ...previous, hypotheses: previous.hypotheses.filter(item => item.id !== id) } : previous);
      await onConfirm();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't save the inference");
    } finally {
      setRevision(value => value + 1);
      setBusy(false);
    }
  }

  return (
    <section className="max-h-64 overflow-y-auto rounded-lg border border-[var(--mana-border)] bg-[var(--mana-panel2)]">
      <button type="button" className="flex w-full items-center gap-2 p-2 text-left font-medium" aria-expanded={open}
        onClick={() => setOpen(value => !value)}>
        <Folder className="h-4 w-4 text-[var(--mana-accent)]" /> Browse memory and skills
      </button>
      {open && <div className="space-y-2 border-t border-[var(--mana-border)] p-2">
        <div className="flex items-center gap-1" role="group" aria-label="Memory view">
          {SECTIONS.map(({ id, label }) => <button type="button" key={id} aria-pressed={section === id}
            className={`rounded px-2 py-1 ${section === id ? "bg-[var(--mana-accent)] text-white" : "hover:bg-[var(--mana-bg)]"}`}
            onClick={() => { setSection(id); setFolder(null); setSkill(null); setError(null); }}>{label}</button>)}
          <button type="button" aria-label="Refresh memory workspace" className="ml-auto p-1"
            onClick={() => setRevision(value => value + 1)}><RefreshCw className="h-3.5 w-3.5" /></button>
        </div>
        {section !== "hypotheses" && <>
          {entries ? <>
            <button type="button" className="text-[var(--mana-accent)]" onClick={() => { setFolder(null); setSkill(null); }}>
              All folders / {folder}
            </button>
            <ul className="space-y-1">
              {entries.map(entry => <li key={entry.id ?? entry.label} className="rounded bg-[var(--mana-bg)] p-2">
                {section === "skills" ? <button type="button" className="font-medium text-[var(--mana-accent)]" disabled={busy}
                  onClick={() => void previewSkill(entry.label)}>{entry.label}</button> : <div className="font-medium">{entry.label}</div>}
                <p className="break-words text-[var(--mana-muted)]">{entry.description}</p>
              </li>)}
            </ul>
            {section === "skills" && showPrivate && skill && <div className="rounded bg-[var(--mana-bg)] p-2">
              <h3 className="font-medium">{skill.name}</h3>
              <pre className="mt-1 whitespace-pre-wrap break-words font-sans">{skill.body}</pre>
            </div>}
          </> : <ul className="grid grid-cols-2 gap-1">
            {folders.map(group => <li key={group.category}>
              <button type="button" className="flex w-full items-center gap-1.5 rounded bg-[var(--mana-bg)] p-2 text-left"
                onClick={() => setFolder(group.category)}><Folder className="h-3 w-3 shrink-0" />
                <span className="min-w-0 flex-1 break-words">{group.category}</span>
                <span className="text-[var(--mana-muted)]">{group.entries.length}</span>
              </button>
            </li>)}
            {!folders.length && <li className="col-span-2 text-[var(--mana-muted)]">
              {section === "skills" && !showPrivate ? "Skills are hidden in stream-safe mode." : "No folders in this view."}
            </li>}
          </ul>}
        </>}
        {section === "hypotheses" && <>
          <p className="text-[var(--mana-muted)]">Review possible locations and their sources. Confidence is qualitative.</p>
          {hypotheses.length === 0 && <p className="text-[var(--mana-muted)]">No hypotheses from the available facts.</p>}
          {hypotheses.map(item => <article key={item.id} className="space-y-1 rounded bg-[var(--mana-bg)] p-2">
            <h3 className="font-medium">{item.topic}</h3>
            <p>{item.text ?? "Multiple stated locations"}</p>
            <p className="text-[var(--mana-muted)]">{item.confidence === "unresolved" ? "Unresolved" : "Supported by two stated facts"}</p>
            <ul className="space-y-1">
              {item.alternatives.map(option => <li key={option.label}>
                <span className="font-medium">{option.label}</span>
                <ul className="list-disc pl-4 text-[var(--mana-muted)]">
                  {option.evidence.map(source => <li key={source.id}>{source.text} ({source.key}, {source.source.replaceAll("_", " ")})</li>)}
                </ul>
              </li>)}
            </ul>
            {item.kind === "inference" && <button type="button" disabled={busy} className="rounded bg-[var(--mana-accent)] px-2 py-1 text-white"
              onClick={() => void confirm(item.id)}>Confirm and save fact</button>}
          </article>)}
        </>}
        {error && <p role="alert" className="text-[var(--mana-warn)]">{error}</p>}
      </div>}
    </section>
  );
}
