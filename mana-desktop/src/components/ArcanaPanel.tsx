import { useLayoutEffect, useRef, useState } from "react";
import type { ManaBackendClient } from "../api/backendClient";
import { inspector, mount, type Action, type Result } from "../arcana/index.mjs";

type Pending = { id: string; summary: string };
interface State {
  ok: boolean;
  profile: string;
  sessionId: string;
  selectionId: string;
  active: string;
  pending: Pending[];
  history: (Action & { id: number; ok: boolean })[];
}

export function safeLink(value: string) {
  try {
    const url = new URL(value);
    return /^https?:\/\//i.test(value) && !/[\s\\]/.test(value) && !url.username && !url.password;
  } catch { return false; }
}

export function ArcanaPanel({ client }: { client: ManaBackendClient }) {
  const root = useRef<HTMLDivElement>(null);
  // A replacement transport can reconnect to the same authenticated session.
  const retained = useRef<{ session: ReturnType<typeof inspector>; cursor: number;
    profile: string; sessionId: string }>();
  const [pending, setPending] = useState<Pending[]>([]);
  const [error, setError] = useState("");
  useLayoutEffect(() => {
    const container = root.current!;
    const lifetime = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let previous: State | undefined;

    let dispose: (() => void) | undefined;
    setPending([]);
    setError("");

    function attach({ active, profile, sessionId, selectionId }: State, session: ReturnType<typeof inspector>) {
      const controller = new AbortController();
      const revisions = new WeakMap<AbortSignal, string>();
      const request = (action: Action, signal: AbortSignal) => {
        const combined = AbortSignal.any([controller.signal, signal]);
        combined.throwIfAborted();
        return client.browserPanel<Result>({
          sessionId, selectionId, active, action: { ...action, revision: revisions.get(signal) },
        }, combined);
      };
      const unmount = mount(container, {
        profile, activePage: () => active,
        storage: {
          getItem(key) { controller.signal.throwIfAborted(); return localStorage.getItem(key); },
          setItem(key, value) { controller.signal.throwIfAborted(); localStorage.setItem(key, value); },
        },
        async orderedTabs({ signal }) {
          const result = await request({ op: "tabs" }, signal);
          if (!result.ok || !result.tabs) throw result;
          return result.tabs;
        },
        client: {
          async snapshot(pageId, { signal }) {
            const result = await request({ op: "snapshot", pageId }, signal);
            if (!result.ok || !result.snapshot) throw result;
            revisions.set(signal, result.snapshot.revision);
            return result.snapshot;
          },
        },
        dispatch: request,
      }, session);
      return () => { controller.abort(); unmount(); };
    }

    async function poll() {
      try {
        const state = await client.browserPanel<State>({ action: { op: "state" } }, lifetime.signal);
        if (lifetime.signal.aborted) return;
        setError("");
        const saved = retained.current;
        const changed = !saved || saved.profile !== state.profile || saved.sessionId !== state.sessionId;
        const reconnect = !dispose && !changed;
        if (!state.ok || changed || previous?.active !== state.active || previous?.selectionId !== state.selectionId) {
          dispose?.();
          dispose = undefined;
        }
        if (!state.ok || changed) {
          saved?.session.clear();
          retained.current = undefined;
        }
        previous = state.ok ? state : undefined;
        setPending(state.ok ? state.pending : []);
        if (!state.ok) return;
        const record = retained.current ??= {
          profile: state.profile, sessionId: state.sessionId, session: inspector(), cursor: 0,
        };
        const { session } = record;
        if (!dispose) {
          if (reconnect) void session.observe({ op: "reconnect" }, async () => ({ ok: true }));
          dispose = attach(state, session);
        }
        for (const { id, ok, op, pageId } of state.history) {
          if (id <= record.cursor) continue;
          record.cursor = id;
          void session.observe({ op, pageId }, async () => ({ ok }), true);
        }
      } catch {
        if (lifetime.signal.aborted) return;
        dispose?.();
        dispose = undefined;
        setPending([]);
        setError("Arcana panel unavailable");
      } finally {
        if (!lifetime.signal.aborted) timer = setTimeout(poll, 1000);
      }
    }
    void poll();
    return () => {
      lifetime.abort();
      clearTimeout(timer);
      dispose?.();
    };
  }, [client]);

  return <>
    {error && <p role="status">{error}</p>}
    {pending.map(({ id, summary }) => <div key={id} className="break-all">
      <p>{summary}</p>
      {(["allow-once", "deny"] as const).map(decision =>
        <button type="button" key={decision} className="p-2 border" onClick={() =>
          void client.decideApproval(id, decision).catch(() => setError("Approval unavailable"))}>
          {decision === "deny" ? "Deny" : "Allow once"}
        </button>)}
    </div>)}
    <div ref={root} className="break-words [&_h3]:font-semibold [&_h3]:mt-3 [&_button]:p-1 [&_button]:border [&_textarea]:w-full [&_input]:w-full [&_input]:bg-transparent [&_textarea]:bg-transparent [&_pre]:whitespace-pre-wrap" />
  </>;
}
