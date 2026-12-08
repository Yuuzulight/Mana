import { useEffect, useRef, useState, type FormEvent } from "react";
import { Music2, Play, Square, Trash2 } from "lucide-react";
import { addLocalPerformance, listLocalPerformances, prepareLocalPerformance, removeLocalPerformance,
  type LocalPerformance, type PerformanceKind } from "../voice/performanceLibrary";

export type PlayLocalPerformance = (performance: LocalPerformance, signal: AbortSignal) => Promise<void>;

const TRACK_TYPES = ".wav,.mp3,.m4a";
const fieldClass = "w-full rounded border border-[var(--mana-border)] bg-[var(--mana-panel)] p-1.5 text-xs";

export function LocalPerformanceLibrary({ play }: { play: PlayLocalPerformance }) {
  const [entries, setEntries] = useState<LocalPerformance[]>([]);
  const [adding, setAdding] = useState(false);
  const [saving, setSaving] = useState(false);
  const [kind, setKind] = useState<PerformanceKind>("humming");
  const [activeId, setActiveId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const playback = useRef<AbortController | null>(null);

  async function refresh() {
    try { setEntries(await listLocalPerformances()); }
    catch { setError("Couldn't open the local recording library."); }
  }

  useEffect(() => {
    void refresh();
    return () => playback.current?.abort();
  }, []);

  async function importPerformance(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const vocal = form.get("vocal");
    if (!(vocal instanceof File) || !vocal.size) {
      setError("Choose an isolated Mana vocal recording.");
      return;
    }
    const backing = form.get("backing");
    setSaving(true);
    setError(null);
    try {
      await addLocalPerformance(await prepareLocalPerformance({
        title: String(form.get("title") ?? ""),
        kind,
        vocal,
        backing: backing instanceof File && backing.size ? backing : undefined,
      }));
      await refresh();
      setAdding(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't import this recording.");
    } finally {
      setSaving(false);
    }
  }

  async function playEntry(entry: LocalPerformance) {
    playback.current?.abort();
    const controller = new AbortController();
    playback.current = controller;
    setActiveId(entry.id);
    setError(null);
    try {
      await play(entry, controller.signal);
    } catch (e) {
      if (!(e instanceof DOMException && e.name === "AbortError")) {
        setError("Couldn't play this recording. Check the file and audio output.");
      }
    } finally {
      if (playback.current === controller) {
        playback.current = null;
        setActiveId(null);
      }
    }
  }

  async function removeEntry(id: string) {
    if (id === activeId) playback.current?.abort();
    setError(null);
    try {
      await removeLocalPerformance(id);
      await refresh();
    } catch {
      setError("Couldn't remove this recording from Mana.");
    }
  }

  return (
    <section aria-label="Imported performances" className="space-y-2 rounded-lg border border-[var(--mana-border)] bg-[var(--mana-panel2)] p-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-1.5 font-medium"><Music2 className="h-4 w-4 text-[var(--mana-accent)]" /> Imported performances</h3>
        <button type="button" aria-expanded={adding} onClick={() => { setAdding(value => !value); setError(null); }}
          className="rounded px-2 py-1 font-medium text-[var(--mana-accent)] hover:bg-[var(--mana-bg)]">
          {adding ? "Close import" : "Import recording"}
        </button>
      </div>
      <p className="text-[var(--mana-muted)]">Play local recordings of Mana humming or singing, with avatar lip sync.</p>
      {adding && <form onSubmit={event => void importPerformance(event)} className="space-y-2">
        <label className="block">Title<input name="title" required maxLength={80} className={fieldClass} /></label>
        <label className="block">
          Type
          <select value={kind} onChange={event => setKind(event.target.value as PerformanceKind)} className={fieldClass}>
            <option value="humming">Humming, up to 30 seconds</option>
            <option value="song">Song, up to 6 minutes</option>
          </select>
        </label>
        <label className="block">Mana vocal recording (WAV, MP3, or M4A)
          <input name="vocal" type="file" accept={TRACK_TYPES} required className={fieldClass} />
        </label>
        {kind === "song" && <label className="block">Instrumental backing track (optional)
          <input name="backing" type="file" accept={TRACK_TYPES} className={fieldClass} />
        </label>}
        <p className="text-[var(--mana-muted)]">
          Use recordings you have permission to play. For karaoke, export both tracks with the same starting point. Each file can be up to 64 MB.
        </p>
        <button type="submit" disabled={saving} className="rounded bg-[var(--mana-accent)] px-2 py-1 text-white disabled:opacity-50">
          {saving ? "Importing…" : "Save recording"}
        </button>
      </form>}
      {entries.length > 0 && <ul className="space-y-1">
        {entries.map(entry => <li key={entry.id} className="flex items-center gap-2 rounded bg-[var(--mana-panel)] p-2">
          <div className="min-w-0 flex-1">
            <div className="break-words font-medium">{entry.title}</div>
            <div className="text-[var(--mana-muted)]">
              {entry.kind === "humming" ? "Humming" : entry.backing ? "Song with backing" : "Solo vocal"}
              {" · "}{Math.round(entry.duration)} sec
            </div>
          </div>
          {activeId === entry.id ? <button type="button" className="p-1 hover:bg-[var(--mana-bg)]" aria-label={`Stop ${entry.title}`}
            onClick={() => playback.current?.abort()}><Square className="h-4 w-4" /></button>
            : <button type="button" className="p-1 hover:bg-[var(--mana-bg)]" aria-label={`Play ${entry.title}`}
              onClick={() => void playEntry(entry)}><Play className="h-4 w-4" /></button>}
          <button type="button" className="p-1 hover:bg-[var(--mana-bg)]" aria-label={`Remove ${entry.title} from Mana`}
            onClick={() => void removeEntry(entry.id)}><Trash2 className="h-4 w-4" /></button>
        </li>)}
      </ul>}
      {error && <p role="alert" className="text-[var(--mana-warn)]">{error}</p>}
    </section>
  );
}
