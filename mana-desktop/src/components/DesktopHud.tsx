import { useEffect, useState } from "react";
import type { ManaBackendClient } from "../api/backendClient";
import type { ManaSettings } from "../types/mana";
import "./desktopHud.css";

type Usage = { fresh: number; cached: number; requests: number; apiUsd: number; kvUsd: number };
type Memory = { used: number; total: number };
export type HudData = {
  latest: { fresh: number; cached: number; limit: number | null } | null;
  memory: { ram?: Memory; vram?: Memory };
  ramReserved: number; vramReserved: number; background: number; profile: string;
  rates: { input: number; cached: number };
  session: Usage; rolling: Usage;
};

export function displayMode(settings?: Partial<ManaSettings> | null) {
  const pet = (settings?.showAvatar ?? true) && !settings?.ringsOnly;
  const rings = !!(settings?.showHudRings || settings?.ringsOnly);
  return { pet, rings, visible: pet || rings };
}

export function visibleDuringChat(settings: Partial<ManaSettings>) {
  return !settings.avatarHidesWithChat && displayMode(settings).visible;
}

export const sessionKey = "mana.hud.session";
export function useHud(client: ManaBackendClient | null, session: string | undefined, paused: boolean) {
  const [data, setData] = useState<HudData>();
  useEffect(() => { setData(undefined); }, [session, client]);
  useEffect(() => {
    if (!client || paused) return;
    let stopped = false;
    let timer: number;
    let request: AbortController | undefined;
    const poll = async () => {
      if (stopped || document.hidden || request) return;
      const controller = new AbortController();
      request = controller;
      const timeout = window.setTimeout(() => controller.abort(), 3000);
      try {
        const result = await client.getDesktopHud(session, controller.signal);
        if (!stopped && !controller.signal.aborted) setData(result);
      } catch {
        if (!stopped && !document.hidden) setData(undefined);
      } finally {
        clearTimeout(timeout);
        request = undefined;
        if (!stopped && !document.hidden) timer = window.setTimeout(poll, 1000);
      }
    };
    const visibility = () => {
      clearTimeout(timer);
      if (document.hidden) request?.abort();
      else void poll();
    };
    document.addEventListener("visibilitychange", visibility);
    void poll();
    return () => {
      stopped = true;
      clearTimeout(timer);
      request?.abort();
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [client, session, paused]);
  return data;
}

const percent = (n?: number, total?: number | null) =>
  n == null || !total ? null : Math.round(100 * n / total);
const label = (p: number | null) => p == null ? "—" : p + "%";
const mb = (m?: Memory) => m ? Math.round(m.used) + " / " + Math.round(m.total) + " MiB" : "Unavailable";
function Ring({ name, value }: { name: string; value: number | null }) {
  return <span className="hud-ring"><svg viewBox="0 0 44 44" aria-hidden="true">
    <circle cx="22" cy="22" r="18" stroke="var(--mana-border)" />
    <circle cx="22" cy="22" r="18" pathLength="100" transform="rotate(-90 22 22)"
      stroke="var(--mana-accent)" strokeLinecap="round"
      strokeDasharray={Math.min(100, value ?? 0) + " 100"} opacity={value ? 1 : 0} />
  </svg><b>{label(value)}</b><span>{name}</span></span>;
}

const money = (amount: unknown) => typeof amount === "number" && Number.isFinite(amount) && amount >= 0
  ? "$" + amount.toFixed(5) : "—";

export function HudRings({ data, paused }: { data?: HudData; paused: boolean }) {
  const [open, setOpen] = useState(false);
  const latest = data?.latest;
  const tokens = latest && latest.fresh + latest.cached;
  const gpu = data?.memory?.vram;
  return <div className="mana-hud" onPointerDown={e => e.stopPropagation()}>
    <button type="button" aria-label="Context and memory details" aria-expanded={open}
      onClick={() => setOpen(v => !v)}>
      <Ring name="CTX" value={percent(tokens ?? undefined, latest?.limit)} />
      <Ring name="VRAM" value={percent(gpu?.used, gpu?.total)} />
      <span>{paused ? "Paused" : "KV hit " + label(percent(latest?.cached, tokens))}</span>
    </button>
    {open && <section aria-label="Local inference details">
      {!data?.session || !data.rolling || !data.memory || !data.rates ? "Waiting for local telemetry" : <>
        <div>Context {latest ? tokens + " / " + (latest.limit ?? "—") : "—"}</div>
        <div>VRAM {mb(gpu)} · RAM {mb(data.memory.ram)}</div>
        <div>Reserved VRAM / RAM {Math.round(data.vramReserved)} / {Math.round(data.ramReserved)} MiB</div>
        {([["Session", data.session], ["Last hour", data.rolling]] as const).map(([title, row]) =>
          <div key={title}><strong>{title}</strong> · {row.fresh} fresh + {row.cached} reused
            <br />API {money(row.apiUsd)} · KV saved {money(row.kvUsd)}</div>)}
        <small>Estimated input only at {money(data.rates.input)} / {money(data.rates.cached)} per 1M fresh / cached tokens.
          Local API bill $0. Excludes power and output.</small>
      </>}
    </section>}
  </div>;
}

export function SidebarHud({ client, session, paused }: {
  client: ManaBackendClient; session?: string; paused: boolean;
}) {
  return <HudRings data={useHud(client, session, paused)} paused={paused} />;
}
