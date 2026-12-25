import { useEffect, useRef, useState, type ReactNode } from "react";
import { advance, HOLD_MS, type Phase } from "../utils/craft";
import { prefersReducedMotion } from "../utils/sakugaSpring";

interface Props {
  label: string;
  children: ReactNode;
  perform: () => Promise<void>;
  refresh: () => Promise<void>;
}

async function collapse(row: HTMLElement | null) {
  if (!row?.animate || prefersReducedMotion()) return;
  const height = row.offsetHeight + "px";
  const animation = row.animate([
    { opacity: 1, height },
    { opacity: 0, height, offset: 0.4 },
    { opacity: 0, height: "0px", paddingBlock: 0, borderBlockWidth: 0, marginBlock: 0 },
  ], { duration: 280, easing: "ease-in-out", fill: "forwards" });
  await animation.finished.catch(() => {});
  return animation;
}

export function HoldAction({ label, children, perform, refresh }: Props) {
  const phase = useRef<Phase>("idle");
  const timer = useRef<number>();
  const [state, setState] = useState<Phase>("idle");
  const [error, setError] = useState("");
  function change(event: Parameters<typeof advance>[1]) {
    phase.current = advance(phase.current, event);
    setState(phase.current);
  }
  function cancel() {
    window.clearTimeout(timer.current);
    change("cancel");
  }
  useEffect(() => {
    window.addEventListener("blur", cancel);
    document.addEventListener("visibilitychange", cancel);
    return () => {
      window.clearTimeout(timer.current);
      window.removeEventListener("blur", cancel);
      document.removeEventListener("visibilitychange", cancel);
    };
  }, []);

  function start(button: HTMLButtonElement) {
    if (phase.current !== "idle") return;
    setError("");
    change("start");
    timer.current = window.setTimeout(async () => {
      if (phase.current !== "holding") return;
      change("elapsed");
      let animation;
      let completed = false;
      try {
        await perform();
        completed = true;
        animation = await collapse(button.closest<HTMLElement>("[data-removable]"));
        await refresh();
      } catch {
        setError(completed ? "Refresh failed" : "Failed");
      } finally {
        animation?.cancel();
        // A failed refresh must never replay a successful mutation.
        if (!completed) change("reset");
      }
    }, HOLD_MS);
  }
  const hint = label + " (hold for 2 seconds)";
  return <button type="button" className="hold-action" data-phase={state}
    aria-label={hint} title={hint} disabled={state === "pending"}
    onClick={e => e.stopPropagation()}
    onPointerDown={e => {
      if (e.button !== 0 || !e.isPrimary) return;
      e.currentTarget.setPointerCapture(e.pointerId);
      start(e.currentTarget);
    }}
    onPointerMove={e => {
      const r = e.currentTarget.getBoundingClientRect();
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) cancel();
    }}
    onPointerUp={cancel} onPointerCancel={cancel} onLostPointerCapture={cancel} onBlur={cancel}
    onKeyDown={e => {
      if (e.key === "Escape") cancel();
      if (e.key !== " " && e.key !== "Enter") return;
      e.preventDefault();
      if (!e.repeat) start(e.currentTarget);
    }}
    onKeyUp={e => { if (e.key === " " || e.key === "Enter") cancel(); }}>
    {children}
    {error && <span role="alert">{error}</span>}
  </button>;
}
