import { useEffect, useState } from "react";
import type { ManaBackendClient, SetupOffer, SetupReport } from "../api/backendClient";

const buttonClass = "px-3 py-1.5 rounded bg-[var(--mana-panel2)] border border-[var(--mana-border)] hover:border-[var(--mana-accent)] disabled:opacity-50";
const sequence = ["llama", "gguf", "whisper-bin", "whisper-model"] as const;

export function BackendProvisioning({ client }: { client: ManaBackendClient }) {
  const [report, setReport] = useState<SetupReport>();
  const [error, setError] = useState("");
  const [connectionError, setConnectionError] = useState("");
  const [pending, setPending] = useState<SetupOffer["target"]>();
  const [speech, setSpeech] = useState<{ language: string; envLanguage?: string }>();
  const voiceReady = report?.backends.whisper.installed;

  useEffect(() => {
    let closed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const next = await client.getBackendSetup();
        if (!closed) {
          setReport(next);
          setConnectionError("");
        }
      } catch (failure) {
        if (!closed) setConnectionError(failure instanceof Error ? failure.message : String(failure));
      } finally {
        if (!closed) timer = setTimeout(poll, 2500);
      }
    }
    void poll();
    return () => { closed = true; clearTimeout(timer); };
  }, [client]);

  useEffect(() => {
    if (!voiceReady) return;
    let closed = false;
    client.getSpeechLanguage().then(
      (value) => { if (!closed) setSpeech(value); },
      (failure: Error) => { if (!closed) setError(failure.message); },
    );
    return () => { closed = true; };
  }, [client, voiceReady]);

  async function install(offer: SetupOffer) {
    setError("");
    setPending(offer.target);
    try {
      const { progress } = await client.installBackend(offer);
      setReport((current) => current && { ...current, activeInstalls: { ...current.activeInstalls, ...progress } });
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setPending(undefined);
    }
  }

  const { llama, gguf, whisper } = report?.backends ?? {};
  const offers = [llama?.offer, gguf?.offer, gguf?.qualityOffer, whisper?.binOffer, whisper?.modelOffer];
  const hasConfiguredAi = llama?.installed && gguf?.installed;
  return (
    <div className="space-y-2 pt-2">
      {report && (
        <p className="text-[var(--mana-muted)]">
          Local chat {hasConfiguredAi ? "ready" : "needs setup"} · Whisper {voiceReady ? "ready" : "needs setup"}
          {report.hardware.contextTokens ? ` · ${report.hardware.contextTokens.toLocaleString()}-token chat context` : ""}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        {offers.map((offer) => offer && (
          <button
            key={offer.id}
            type="button"
            className={buttonClass}
            disabled={!offer.digestAvailable || pending === offer.target || report?.activeInstalls[offer.target]?.state === "running"}
            onClick={() => void install(offer)}
          >
            Install {offer.label}
            {offer.sizeBytes ? ` (${(offer.sizeBytes / 1000 ** 2).toLocaleString(undefined, { maximumFractionDigits: 0 })} MB)` : ""}
          </button>
        ))}
      </div>
      {llama?.offer?.checkError && <p role="alert">{llama.offer.checkError}</p>}
      {whisper && !whisper.binInstalled && !whisper.binOffer && (
        <p>Whisper CLI unavailable. Use an Apple Silicon Mana package with the bundled speech runtime.</p>
      )}
      {sequence.map((target) => {
        const job = report?.activeInstalls[target];
        if (!job || job.state === "done") return null;
        return (
          <div key={target} role="status">
            {job.label ?? target} · {job.error ?? job.step}
            {job.state === "running" && job.percent != null && (
              <progress className="ml-2" aria-label={`${target} installation`} max={100} value={job.percent} />
            )}
          </div>
        );
      })}
      {voiceReady && speech && (
        <label className="flex items-center gap-2">
          Whisper language
          <select
            className={buttonClass}
            value={speech.envLanguage ?? speech.language}
            disabled={Boolean(speech.envLanguage)}
            onChange={async (event) => {
              try {
                setSpeech(await client.setSpeechLanguage(event.target.value));
                setError("");
              } catch (failure) {
                setError(failure instanceof Error ? failure.message : String(failure));
              }
            }}
          >
            <option value="en">English</option>
            <option value="zh">Mandarin Chinese</option>
            <option value="auto">Auto-detect</option>
            {speech.envLanguage && !["en", "zh", "auto"].includes(speech.envLanguage) && (
              <option value={speech.envLanguage}>{speech.envLanguage}</option>
            )}
          </select>
        </label>
      )}
      {!report && <p role="status">Connecting to the local backend…</p>}
      {(error || connectionError) && <p role="alert">{error || connectionError}</p>}
    </div>
  );
}
