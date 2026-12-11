import type { MemoryVisibility } from "./mana";

export interface MemoryWorkspaceSource {
  id: string;
  key: string;
  text: string;
  source: string;
  updatedAt: string | null;
  visibility: MemoryVisibility;
}

export interface MemoryWorkspaceHypothesis {
  id: string;
  schemaVersion: 1;
  kind: "alternatives" | "inference";
  topic: string;
  text?: string;
  confidence: "unresolved" | "supported-by-premises";
  alternatives: { label: string; evidence: MemoryWorkspaceSource[] }[];
}

export interface MemoryWorkspaceFolder {
  category: string;
  entries: {
    id?: string;
    label: string;
    description: string;
    visibility: MemoryVisibility;
  }[];
}

export interface MemoryWorkspace {
  publicScope: boolean;
  folders: { memory: MemoryWorkspaceFolder[]; skills: MemoryWorkspaceFolder[] };
  hypotheses: MemoryWorkspaceHypothesis[];
}
