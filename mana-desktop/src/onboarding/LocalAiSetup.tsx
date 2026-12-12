import { useCallback, useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import type { ManaBackendClient } from "../api/backendClient";
import { validateGgufModel } from "../api/tauriBridge";
import type { HardwareProfile } from "../types/mana";
import type { DetectedSetup, SetupInstalls, SetupOffer, SetupReport } from "../types/setup";

const button = "rounded border border-[var(--mana-border)] bg-[var(--mana-panel2)] px-2 py-1 hover:border-[var(--mana-accent)] disabled:opacity-50";

function sizeLabel(bytes: number) {
  return bytes >= 1_000_000_000 ? `${(bytes / 1_000_000_000).toFixed(1)} GB` : `${Math.ceil(bytes / 1_000_000)} MB`;
}

function supportsInstall(offer: SetupOffer, hw: HardwareProfile | null): boolean {
  if (offer.target !== "llama" && offer.target !== "whisper-bin") return true;
  if (hw?.os !== "windows" || hw.arch !== "x86_64") return false;
  return offer.target === "whisper-bin" || Boolean(offer.buildVariant?.startsWith("bin-win-"));
}

interface LocalAiSetupProps {
  client: ManaBackendClient;
  hardware: HardwareProfile | null;
  scanRevision: number;
}

export function LocalAiSetup({ client, hardware, scanRevision }: LocalAiSetupProps) {
  const [report, setReport] = useState<SetupReport | null>(null);
  const [progress, setProgress] = useState<SetupInstalls>({});
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const actionInProgress = useRef(false);
  const running = Object.values(progress).some((job) => job.state === "running");

  const scan = useCallback(async () => {
    const next = await client.getSetupReport();
    setReport(next);
    setProgress(next.activeInstalls);
  }, [client]);

  const run = useCallback(async (action: () => Promise<void>) => {
    if (actionInProgress.current) return;
    actionInProgress.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await action();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      actionInProgress.current = false;
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    void run(scan);
  }, [run, scan, scanRevision]);

  useEffect(() => {
    if (!running) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const next = await client.getSetupInstalls();
        if (!active) return;
        setProgress(next);
        setError("");
        if (!Object.values(next).some((job) => job.state === "running")) {
          void run(scan);
          return;
        }
      } catch (reason) {
        if (!active) return;
        setError(reason instanceof Error ? reason.message : String(reason));
      }
      if (active) timer = setTimeout(poll, 1500);
    };
    timer = setTimeout(poll, 1500);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [client, run, running, scan]);

  const useExisting = (setup: DetectedSetup) => void run(async () => {
    if (setup.kind === "gguf") await validateGgufModel(setup.path);
    await client.useDetectedSetup(setup);
    await scan();
    setNotice(setup.kind === "gguf" ? "Local model selected." : `Using ${setup.model} on your local server.`);
  });

  const chooseRuntime = (event: FormEvent<HTMLFormElement>, backend: SetupReport["externalBackends"][number]) => {
    event.preventDefault();
    const model = new FormData(event.currentTarget).get("model");
    if (typeof model === "string" && backend.models.includes(model)) {
      useExisting({ kind: "openai_compatible", provider: backend.id, baseUrl: backend.baseUrl, model });
    }
  };

  return (
    <div className="space-y-2 border-t border-[var(--mana-border)] pt-2">
      {report && (
        <p className="text-[var(--mana-muted)]">
          llama.cpp {report.backends.llama.installed ? "ready" : "missing"} ·
          {" "}Chat model {report.backends.gguf.installed ? "ready" : "needed"} ·
          {" "}Whisper {report.backends.whisper.binInstalled && report.backends.whisper.modelInstalled ? "ready" : "setup needed"}
        </p>
      )}
      {report?.externalBackends.filter((backend) =>
        backend.kind === "openai_compatible" && backend.running && backend.models.length > 0
      ).map((backend) => (
        <form key={backend.id} className="flex flex-wrap items-center gap-2" onSubmit={(event) => chooseRuntime(event, backend)}>
          <label className="flex items-center gap-2">
            {backend.label} model
            <select className={button} name="model">
              {backend.models.map((model) => <option key={model}>{model}</option>)}
            </select>
          </label>
          <button type="submit" disabled={busy || running} className={button}>Use {backend.label}</button>
        </form>
      ))}
      {report?.detectedModels.some((model) => model.path !== report.backends.gguf.path) && (
        <details className="space-y-1">
          <summary className="cursor-pointer">Use a GGUF model already on this computer</summary>
          {report.detectedModels.filter((model) => model.path !== report.backends.gguf.path).map((model) => (
            <div key={model.path} className="flex items-center justify-between gap-2">
              <span className="min-w-0 truncate" title={model.path}>
                {model.path.split(/[\\/]/).pop()} · {model.source}
                {model.sizeBytes ? ` · ${sizeLabel(model.sizeBytes)}` : ""}
                {model.fit === "wont_fit" && " · May exceed available memory"}
              </span>
              <button type="button" className={button} disabled={busy || running} aria-label={`Use model ${model.path.split(/[\\/]/).pop()}`}
                onClick={() => useExisting({ kind: "gguf", path: model.path })}>Use model</button>
            </div>
          ))}
        </details>
      )}
      {report?.offers.map((offer) => {
        const compatible = supportsInstall(offer, hardware);
        return (
          <div key={offer.target} className="flex flex-wrap items-center justify-between gap-2">
            <span>{offer.label}{offer.sizeBytes ? ` · ${sizeLabel(offer.sizeBytes)}` : ""}</span>
            {compatible && offer.digestAvailable ? (
              <button type="button" className={button} disabled={busy || running} aria-label={`Download and install ${offer.label}`}
                onClick={() => void run(async () => setProgress(await client.installSetupOffer(offer)))}>
                Download and install
              </button>
            ) : (
              <span className="text-[var(--mana-muted)]">
                {compatible ? "Verified download unavailable" : "Manual installation on this platform"}
              </span>
            )}
          </div>
        );
      })}
      <ul aria-live="polite">
        {Object.entries(progress).map(([target, job]) => (
          <li key={target}>
            {target} · {job.step}{job.state === "running" && job.percent !== null ? ` (${job.percent}%)` : ""}
            {job.error && ` · ${job.error}`}
          </li>
        ))}
      </ul>
      {notice && <p role="status">{notice}</p>}
      {error && <p role="alert" className="text-[var(--mana-warn)]">{error}</p>}
      <button type="button" className={button} disabled={busy || running} onClick={() => void run(scan)}>
        {busy ? "Checking local AI…" : "Scan local AI again"}
      </button>
    </div>
  );
}
