export type InstallTarget = "llama" | "gguf" | "whisper-bin" | "whisper-model";

export interface SetupOffer {
  target: InstallTarget;
  id: string;
  label: string;
  tier: string;
  buildVariant?: string;
  sizeBytes: number | null;
  digestAvailable: boolean;
}

export type DetectedSetup =
  | { kind: "gguf"; path: string }
  | { kind: "openai_compatible"; provider: string; baseUrl: string; model: string };

export interface SetupInstall {
  state: "running" | "done" | "failed";
  step: string;
  percent: number | null;
  error: string | null;
}

export type SetupInstalls = Partial<Record<InstallTarget, SetupInstall>>;

export interface SetupReport {
  backends: {
    llama: { installed: boolean };
    gguf: { installed: boolean; path: string | null };
    whisper: { binInstalled: boolean; modelInstalled: boolean };
  };
  detectedModels: { path: string; source: string; sizeBytes: number | null; fit: string }[];
  externalBackends: {
    id: string;
    label: string;
    kind: string;
    baseUrl: string;
    running: boolean;
    models: string[];
  }[];
  offers: SetupOffer[];
  activeInstalls: SetupInstalls;
}
