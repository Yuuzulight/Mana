import type { AttachmentCitation } from "./attachmentCitation";

export type InferenceBackend = "cuda" | "metal" | "rocm" | "vulkan" | "cpu";

export interface GpuDeviceInfo {
  name: string;
  vendor: string;
  vramTotalMb: number | null;
  vramFreeMb: number | null;
  unifiedMemory: boolean;
  driver: string | null;
  supportedBackends: InferenceBackend[];
}

export interface HardwareProfile {
  os: string;
  arch: string;
  cpuBrand: string;
  cpuCores: number;
  ramTotalMb: number;
  ramFreeMb: number;
  gpus: GpuDeviceInfo[];
  recommendedBackend: InferenceBackend;
  availableBackends: InferenceBackend[];
  recommendedGpuLayers: number;
  recommendedModelTier: string;
  diagnostics: string[];
}

export interface PlatformInfo {
  os: string;
  arch: string;
  displayServer: string;
  supportsTransparentWindows: boolean;
  supportsClickThrough: boolean;
  supportsGlobalWindowPosition: boolean;
  webviewEngine: string;
  limitationNotes: string[];
}

export interface ServiceRowStatus {
  key: string;
  label: string;
  status: "starting" | "ready" | "unavailable" | "external" | "stopped";
  detail?: string | null;
}

export interface BackendConnectionInfo {
  baseUrl: string;
  launcherKey: string;
  isLocal: boolean;
}

export interface ManaSettings {
  schemaVersion: number;
  backendBaseUrl: string;
  themePreset: string;
  accentHex: string | null;
  userName: string | null;
  wakePrefilter: string | null;
  wakeWordRequired: boolean;
  echoCancellation: boolean;
  silenceBufferMs: number | null;
  vadThreshold: number | null;
  localOnly: boolean;
  noCheckIns: boolean;
  bargeInMode: string;
  voiceprintGate: string | null;
  speakerThreshold: number | null;
  activePresetId: string | null;
  avatarClickThrough: boolean;
  avatarLeft: number | null;
  avatarTop: number | null;
  hotkeys: Record<string, string>;
  chatBubbles: boolean;
  captions: boolean | null;
  dictateAnywhere: boolean;
  dictateKey: string | null;
  dictateHoldThresholdMs: number | null;
  avatarHidesWithChat: boolean;
  showAvatar: boolean;
  gamingModeDetection: boolean;
  holdSpeechDuringAudio: boolean;
  cameraSnapshots: boolean;
  keepVoiceClips: boolean;
  cameraSnapshotFolder: string | null;
  desktopActionFolders: string[] | null;
  addOnsAllowed: string[];
  pinnedChats: string[];
  seenChats: Record<string, string>;
  chatsSeenSince: string | null;
  avatarFraming: string;
  overlayFraming: string;
  overlayScale: number;
  lastSessionId: string | null;
  lastSessionAuto: boolean;
  railTool: string | null;
  railToolPinned: boolean;
  railToolWidth: number | null;
  settingsGroup: string;
  firstRunWizardDismissed: boolean;
  inferenceBackendOverride: string | null;
  gpuLayersOverride: number | null;
  audioInputDevice: string | null;
  audioOutputDevice: string | null;
  startOnLogin: boolean;
  autoCheckUpdates: boolean;
  activeAvatarSlug: string | null;
}

export interface InstalledAvatarInfo {
  slug: string;
  format?: "mana2d" | "live2d" | "png" | "vrm";
  model3RelativePath: string;
  model3Url: string;
  previewImageUrl?: string | null;
  posterUrl?: string | null;
  previewWebpUrl?: string | null;
  hasPreset: boolean;
}

export interface Live2DStatus {
  webCoreInstalled: boolean;
  nativeCoreInstalled: boolean;
  webCoreUrl: string | null;
  avatars: InstalledAvatarInfo[];
  activeAvatarSlug: string | null;
}

export interface AvatarImportResult {
  success: boolean;
  model3JsonPath: string | null;
  avatarName: string | null;
  presetWritten: boolean;
  error: string | null;
}

export interface CubismCoreImportResult {
  success: boolean;
  corePath: string | null;
  webCoreAvailable: boolean;
  nativeCoreAvailable: boolean;
  error: string | null;
}

export interface MigrationStatus {
  v1Detected: boolean;
  v1SettingsPath: string;
  v2Migrated: boolean;
  backupPath: string | null;
  migratedAt: string | null;
  hasAvatars: boolean;
  hasModels: boolean;
  hasNodeBotData: boolean;
  notes: string[];
}

export interface MigrationResult {
  success: boolean;
  backupPath: string | null;
  settingsMigrated: boolean;
  adminTokenMigrated: boolean;
  notes: string[];
  error: string | null;
}

export interface AudioDevicesReport {
  hostName: string;
  inputs: string[];
  outputs: string[];
  defaultInput: string | null;
  defaultOutput: string | null;
  error: string | null;
}

export interface DiscoveredGguf {
  name: string;
  path: string;
  sizeMb: number;
  validGgufHeader: boolean;
}

export interface ModelCompatibility {
  fileSizeMb: number;
  estimatedVramMb: number;
  fitsAccelerator: boolean;
  recommendedNgl: number;
  warning: string | null;
}

export interface UpdateCheckReport {
  enabled: boolean;
  updateAvailable: boolean;
  version: string | null;
  notes: string | null;
  error: string | null;
}

export type AvatarStateName =
  | "idle"
  | "talking"
  | "excited"
  | "sad"
  | "angry"
  | "disgusted"
  | "thinking"
  | "working"
  | "waiting"
  | "done"
  | "dreaming"
  | "listening";

export interface DetectedArtifact {
  id: string;
  language: string;
  title: string;
  content: string;
  threadId: string;
  versionIndex: number;
  totalVersions: number;
  sessionId?: string;
  createdAt: string;
}

export interface ManaSessionSummary {
  id: string;
  title: string;
  updatedAt?: string;
  turnCount?: number;
  folder?: string | null;
}

export type TaskStepStatus = "pending" | "in_progress" | "done" | "skipped" | "failed";

export interface TaskChecklistStep {
  title: string;
  status: TaskStepStatus;
}

// #1541: one entry of GET /background-tasks (node-bot's
// background-tasks-capability.js). progress and etaSeconds are only set where
// the backend really measures them; steps is a checklist where it has one.
export type BackgroundTaskStatus = "running" | "scheduled" | "waiting" | "paused" | "done" | "failed" | "cancelled";

export interface BackgroundTask {
  id: string;
  kind: string;
  title: string;
  status: BackgroundTaskStatus;
  startedAt?: string;
  endedAt?: string;
  nextRunAt?: string;
  progress?: { done: number; total: number; unit?: string };
  etaSeconds?: number;
  detail?: string;
  currentAction?: string;
  steps?: TaskChecklistStep[];
  canCancel?: boolean;
  reportAvailable?: boolean;
  // #491: self-work and research can be paused for a mid-task handoff.
  canPause?: boolean;
  paused?: boolean;
  sessionId?: string;
}

export interface AttachmentBatchReport {
  title: string;
  text: string;
  sources: { name: string; status: "analyzed" | "partial" | "unreadable" }[];
}

export interface ReplyStreamEvent {
  type: string;
  turnAt?: string;
  attachmentCitations?: AttachmentCitation[];
  taskId?: string;
  taskWidgets?: string[];
  text?: string;
  sentence?: string;
  reply?: string;
  sessionId?: string;
  expression?: string;
  step?: string;
  steps?: TaskChecklistStep[];
  planSteps?: TaskChecklistStep[];
  description?: string;
  label?: string;
  name?: string;
  phase?: string;
  status?: string;
  ok?: boolean;
  error?: string;
}

export interface ChatTurnVersion {
  assistant: string;
  attachmentCitations?: AttachmentCitation[];
  thought?: string;
  steps?: { label?: string; description?: string; detail?: string; status?: string }[];
  at?: string;
}

export type MinimapTurnAccent = "error" | "approval" | "artifact" | "tools" | "edited";

export interface ChatMinimapEntry {
  index: number;
  promptPreview: string;
  replyPreview: string;
  accent: MinimapTurnAccent | null;
  accentLabel: string | null;
  versionLabel: string | null;
  ariaLabel: string;
}

export interface ChatTurn {
  user: string;
  assistant: string;
  attachmentCitations?: AttachmentCitation[];
  at?: string;
  expression?: string;
  versions?: (string | ChatTurnVersion)[];
  activeVersion?: number;
  versionIndex?: number;
  edited?: boolean;
  steps?: { label?: string; description?: string; detail?: string; status?: string }[];
  planSteps?: TaskChecklistStep[];
  // #1541: background tasks she pinned as live cards in this reply.
  taskWidgets?: string[];
}

export interface DoctorCheck {
  name: string;
  status: "pass" | "warn" | "fail";
  message: string;
}

export interface DoctorReport {
  ok: boolean;
  summary: { pass: number; warn: number; fail: number };
  checks: DoctorCheck[];
}

export interface BrowserAutomationActivity {
  page: { url: string; title: string } | null;
  screenshot: { base64: string } | null;
  log: { at: string; summary: string }[];
  blocked: { url: string; count: number } | null;
  takeOver: { active: boolean; needsYou: string | null };
}

export interface BrowserManualFrame {
  image: string;
  width: number;
  height: number;
  url: string;
}

export interface BrowserPreviewTabs {
  sessionId: string | null;
  activeTabId: string | null;
  tabs: { id: string; number: number }[];
}

export interface BrowserPreviewFrame {
  sessionId: string;
  tabId: string;
  image: string;
  title: string;
}

export interface DesktopControlActionLog {
  at: string;
  app: string | null;
  action: string;
  status: string;
  summary?: string;
  reason?: string;
}

export interface DesktopControlStatus {
  sessionId: string;
  enabled: boolean;
  paused: boolean;
  pauseReason: string | null;
  allowedApps: string[];
  activeApp: string | null;
  lastCursor: { x: number; y: number } | null;
  recentActions: DesktopControlActionLog[];
}

export interface McpServerOAuthConfig {
  enabled: boolean;
  clientId?: string;
  authorizationUrl?: string;
  tokenUrl?: string;
  scope?: string;
}

export interface McpServerAuthStatus {
  required: boolean;
  status: "none" | "signed_out" | "authorizing" | "signed_in" | "expired";
  expiresAt: string | null;
  hasRefreshToken: boolean;
  scope: string | null;
  issuer: string | null;
  lastAuthError: string | null;
}

export interface McpServerTransport {
  kind: "stdio" | "http";
  command?: string;
  args?: string[];
  envAllowlist?: string[];
  url?: string;
  oauth?: McpServerOAuthConfig;
}

export interface McpServerStatus {
  id: string;
  name: string;
  transport: McpServerTransport;
  allowedTools: string[];
  registeredAt?: string;
  status: "connected" | "disconnected" | "failed";
  lastSeen: string | null;
  lastError: string | null;
  toolCount: number;
  registeredToolCount: number;
  discoveredTools?: string[];
  auth?: McpServerAuthStatus;
}

export interface McpHealthReport {
  ok?: boolean;
  status: string;
  configured: boolean;
  message: string;
  count: number;
  connectedCount: number;
  failedCount: number;
  disconnectedCount: number;
  servers: McpServerStatus[];
}

export interface ConnectorItem {
  kind: "mcp" | "plugin";
  key: string;
  name: string;
  category?: string;
  description?: string | null;
  enabled: boolean;
  status: "connected" | "disconnected" | "failed" | "disabled" | "idle";
  message: string;
  toolCount?: number;
  registeredToolCount?: number;
  lastSeen?: string | null;
  lastError?: string | null;
  transport?: McpServerTransport | null;
}

export interface EmbedderStatus {
  device: "cpu" | "gpu";
  savedDevice: "cpu" | "gpu" | null;
  envOverride: "cpu" | "gpu" | null;
  enabled: boolean;
  model: string | null;
  configuredDevice: "cpu" | "gpu";
  running: boolean;
  activeDevice: "cpu" | "gpu" | null;
  estimate: { ramMb?: number; vramMb?: number } | null;
}

// #315: plugins/video-generation
export type VideoAspect = "landscape" | "portrait" | "square";

export interface VideoMeta {
  id: string;
  file: string;
  prompt: string;
  seconds: number;
  aspect: VideoAspect;
  imageToVideo: boolean;
  bytes: number;
  createdAt: number;
}

export interface VideoJob {
  id: string;
  status: "queued" | "running" | "done" | "error" | "cancelled";
  source: "manual" | "agent";
  prompt: string;
  seconds: number;
  aspect: VideoAspect;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  error?: string;
  video?: VideoMeta;
}

export interface PluginStoreEntry {
  name: string;
  url?: string;
  version?: string;
  author?: string;
  description?: string;
  category?: string;
  installed?: boolean;
  enabled?: boolean;
  tier?: string;
}

export interface PluginStoreResponse {
  installed: PluginStoreEntry[];
  available: PluginStoreEntry[];
  all: PluginStoreEntry[];
  plugins: PluginStoreEntry[];
  addons: PluginStoreEntry[];
}

export interface PluginInstallResult {
  success: boolean;
  name?: string;
  version?: string;
  description?: string;
  author?: string;
  path?: string;
  url?: string;
  error?: string;
}

/** #1596: who a remembered fact may be shown to. */
export type MemoryVisibility = "private" | "public";

/** #1596: auto follows capture apps; public/private are the user's override. */
export type MemoryScopeMode = "auto" | "public" | "private";

/** #1596: GET/POST /api/memory/scope -- the memory gate's state. */
export interface MemoryScopeStatus {
  scope: MemoryVisibility;
  mode: MemoryScopeMode;
  reasons: string[];
  engagedAt: string | null;
  detectedApps: string[];
  signals: string[];
  autoDetect: boolean;
}
