export interface CodingAgent {
  id: string;
  name: string;
  kind: "cloud" | "local";
  available: boolean;
}

export interface CodingPiecePlan {
  id: string;
  title: string;
  task: string;
  agentId: string;
  expectedFiles: string[];
  dependsOn: string[];
}

export interface CodingPiece extends CodingPiecePlan {
  agentName: string;
  status: string;
  stopping?: boolean;
  error?: string | null;
  summary?: string | null;
  progress: { stage: string; message: string; percent: number | null }[];
  redirectGuidance?: string | null;
  changedFiles: string[];
}

export interface CodingTeam {
  id: string;
  goal: string;
  projectPath: string;
  status: string;
  pieces: CodingPiece[];
  fileConflicts: { pieceA: string; pieceB: string; files: string[]; resolution: string }[];
  unapprovedCloudAgents: string[];
  requiredCloudAgents: { agentId: string; agentName: string; pieceIds: string[] }[];
  combinedReview: {
    summary: string;
    pendingReviews: { id: string; relativePath: string; diff?: string }[];
    overlappingChangedFiles: { file: string; pieceIds: string[] }[];
  } | null;
}
