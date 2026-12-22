import { enabled, usePacks } from "../contentPacks";

export function ContentPacks() {
  const { catalog, active, change, playbackError } = usePacks();
  if (!catalog) return null;
  return (
    <section className="py-3 space-y-2 text-sm">
      <h3>Companion content packs</h3>
      <p className="break-all">Drop pack folders into {catalog.root}</p>
      {catalog.error && <p role="alert">{catalog.error}</p>}
      {playbackError && <p role="alert">{playbackError}</p>}
      {!active && <p>Using standard companion settings</p>}
      {catalog.entries.map(p => (
        <div key={p.id} className="flex flex-wrap gap-3 items-center">
          <strong>{p.manifest?.name ?? p.id}</strong>
          {p.manifest && <span>{p.id}</span>}
          {p.error && <span role="alert">{p.error}</span>}
          <label>
            <input type="checkbox" checked={enabled(p.id)} disabled={!!p.error && !enabled(p.id)}
              onChange={e => change(p.id, e.target.checked ? "enable" : "disable")} /> Enabled
          </label>
          <button type="button" className="underline disabled:opacity-50"
            disabled={!enabled(p.id) || !!p.error || p === active}
            onClick={() => change(p.id, "apply")}>{p === active ? "Active" : "Apply"}</button>
        </div>
      ))}
      <p>Click the companion for reactions. Action sequences require Mana2D.</p>
    </section>
  );
}
