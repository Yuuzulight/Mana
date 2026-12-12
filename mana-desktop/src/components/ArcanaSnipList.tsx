import { useEffect, useState } from "react";
import { X } from "lucide-react";
import { arcanaSnipFile, type ArcanaSnip } from "../utils/arcanaSnipHistory";

interface ArcanaSnipListProps {
  snips: ArcanaSnip[];
  slots: number;
  disabled: boolean;
  onAttachImages: (files: File[]) => void;
  onRename: (id: number, name: string) => void;
  onRemove: (id: number) => void;
}

function SnipPreview({ snip }: { snip: ArcanaSnip }) {
  const [url, setUrl] = useState("");
  useEffect(() => {
    const preview = URL.createObjectURL(snip.file);
    setUrl(preview);
    return () => URL.revokeObjectURL(preview);
  }, [snip.file]);
  return (
    <details className="min-w-0">
      <summary className="cursor-pointer text-[var(--mana-accent)]">Review crop</summary>
      {url && <img src={url} alt={snip.name.trim() || `Selection ${snip.id}`} className="mt-1 max-h-44 max-w-full rounded border border-[var(--mana-border)] object-contain" />}
    </details>
  );
}

export function ArcanaSnipList({ snips, slots, disabled, onAttachImages, onRename, onRemove }: ArcanaSnipListProps) {
  const [selected, setSelected] = useState<number[]>([]);
  const chosen = snips.filter(({ id }) => selected.includes(id));
  const tooMany = chosen.length > slots;

  return (
    <section aria-label="Saved Arcana regions" className="space-y-1.5">
      <h3 className="font-medium text-[var(--mana-muted)]">Saved regions</h3>
      {snips.length === 0 && <p className="text-[var(--mana-muted)]">Draw regions on this tab to save them here.</p>}
      {snips.length > 0 && (
        <>
          <ul className="max-h-44 space-y-1.5 overflow-y-auto">
            {[...snips].reverse().map((snip) => (
              <li key={snip.id} className="space-y-1 rounded border border-[var(--mana-border)] p-1.5">
                <div className="flex items-center gap-1.5">
                  <input
                    type="checkbox"
                    aria-label={`Select ${snip.name.trim() || `selection ${snip.id}`}`}
                    checked={selected.includes(snip.id)}
                    onChange={(event) => {
                      const checked = event.target.checked;
                      setSelected((ids) => checked ? [...ids, snip.id] : ids.filter((id) => id !== snip.id));
                    }}
                  />
                  <input
                    aria-label={`Name selection ${snip.id}`}
                    className="min-w-0 flex-1 rounded bg-[var(--mana-panel2)] px-1.5 py-1"
                    value={snip.name}
                    maxLength={80}
                    onChange={(event) => onRename(snip.id, event.target.value)}
                  />
                  <button
                    type="button"
                    aria-label={`Delete ${snip.name.trim() || `selection ${snip.id}`}`}
                    onClick={() => {
                      setSelected((ids) => ids.filter((id) => id !== snip.id));
                      onRemove(snip.id);
                    }}
                    className="rounded p-1 hover:text-red-400"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
                {snip.title && <p className="truncate text-[var(--mana-muted)]" title={snip.title}>{snip.title}</p>}
                <SnipPreview snip={snip} />
              </li>
            ))}
          </ul>
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              className="rounded border border-[var(--mana-border)] bg-[var(--mana-panel2)] px-2 py-1 disabled:opacity-50"
              disabled={disabled || tooMany || chosen.length === 0}
              onClick={() => {
                onAttachImages(chosen.map(arcanaSnipFile));
                setSelected([]);
              }}
            >
              Add selected to draft
            </button>
            <span className="text-[var(--mana-muted)]" role={tooMany ? "status" : undefined}>
              {chosen.length} selected · {slots} image {slots === 1 ? "slot" : "slots"} left
            </span>
          </div>
        </>
      )}
    </section>
  );
}
