import type { CodingAgent, CodingPiecePlan, CodingTeam } from "../types/codingTeams";
import type { MemoryWorkspace } from "../types/memoryWorkspace";
import type { DetectedSetup, SetupInstalls, SetupOffer, SetupReport } from "../types/setup";
import type {
  AttachmentBatchReport,
  BackgroundTask,
  BrowserAutomationActivity,
  BrowserManualFrame,
  BrowserPreviewFrame,
  BrowserPreviewTabs,
  ChatTurn,
  ConnectorItem,
  DesktopControlStatus,
  DoctorReport,
  EmbedderStatus,
  ManaSessionSummary,
  McpHealthReport,
  McpServerAuthStatus,
  McpServerStatus,
  McpServerTransport,
  MemoryScopeMode,
  MemoryScopeStatus,
  MemoryVisibility,
  PluginInstallResult,
  PluginStoreResponse,
  ReplyStreamEvent,
  TaskChecklistStep,
  VideoAspect,
  VideoJob,
  VideoMeta,
} from "../types/mana";

export const MAX_REPLY_IMAGES = 10;
export const MAX_REPLY_FILES = 10;
export const MAX_ATTACHMENT_BATCH_FILES = 4;
const REPLY_BODY_LIMIT_BYTES = 15 * 1024 * 1024;

export interface DocumentPreflight {
  status: "approved" | "pending";
  requestIds: string[];
}

export class ManaBackendClient {
  private baseUrl: string;
  private launcherKey: string;

  constructor(baseUrl = "http://127.0.0.1:5005", launcherKey = "") {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.launcherKey = launcherKey;
  }

  public configure(baseUrl: string, launcherKey: string) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.launcherKey = launcherKey;
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    const h: Record<string, string> = { ...extra };
    if (this.launcherKey) {
      h["x-admin-token"] = this.launcherKey;
    }
    return h;
  }

  private async requestJson<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers: this.headers(init?.headers as Record<string, string> | undefined),
    });
    if (!res.ok) {
      let msg = `${res.status} ${res.statusText}`;
      try {
        const body = (await res.json()) as { error?: string };
        if (body?.error) msg = body.error;
      } catch {
        // ignore JSON parse errors
      }
      throw new Error(msg);
    }
    return (await res.json()) as T;
  }

  async getAttachmentCitationPreview(sessionId: string, previewId: string, signal?: AbortSignal): Promise<Blob> {
    const url = `${this.baseUrl}/documents/citation-preview/${encodeURIComponent(previewId)}?sessionId=${encodeURIComponent(sessionId)}`;
    const res = await fetch(url, { headers: this.headers(), signal, cache: "no-store", redirect: "error" });
    if (!res.ok) throw new Error("The original attachment preview is unavailable.");
    return res.blob();
  }

  async getSetupReport(): Promise<SetupReport> {
    return this.requestJson("/setup/backends");
  }

  async getSetupInstalls(): Promise<SetupInstalls> {
    return (await this.requestJson<{ progress: SetupInstalls }>("/setup/backends/progress")).progress;
  }

  async installSetupOffer(offer: SetupOffer): Promise<SetupInstalls> {
    const payload = {
      target: offer.target,
      tier: offer.buildVariant ?? offer.tier,
      modelId: offer.id,
      background: true,
    };
    return (await this.requestJson<{ progress: SetupInstalls }>("/setup/backends/install", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    })).progress;
  }

  async useDetectedSetup(setup: DetectedSetup): Promise<void> {
    await this.requestJson("/setup/backends/configure-detected", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(setup),
    });
  }

  async listCodingAgents(): Promise<CodingAgent[]> {
    return (await this.requestJson<{ agents: CodingAgent[] }>("/coding-hub/agents")).agents;
  }

  async listCodingTeams(): Promise<CodingTeam[]> {
    return (await this.requestJson<{ teams: CodingTeam[] }>("/coding-hub/teams")).teams;
  }

  private async changeCodingTeam(path: string, body?: object, method = "POST"): Promise<CodingTeam> {
    return (await this.requestJson<{ team: CodingTeam }>(`/coding-hub/teams${path}`, {
      method,
      ...(body && {
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    })).team;
  }

  proposeCodingTeam(goal: string, projectPath: string): Promise<CodingTeam> {
    return this.changeCodingTeam("", { goal, projectPath });
  }

  editCodingTeam(teamId: string, pieces: CodingPiecePlan[]): Promise<CodingTeam> {
    return this.changeCodingTeam(`/${encodeURIComponent(teamId)}/plan`, { pieces }, "PATCH");
  }

  approveCodingTeam(teamId: string, approvedCloudAgents: string[]): Promise<CodingTeam> {
    return this.changeCodingTeam(`/${encodeURIComponent(teamId)}/approve`, { approvedCloudAgents, background: true });
  }

  cancelCodingTeam(teamId: string): Promise<CodingTeam> {
    return this.changeCodingTeam(`/${encodeURIComponent(teamId)}/cancel`);
  }

  stopCodingPiece(teamId: string, pieceId: string): Promise<CodingTeam> {
    return this.changeCodingTeam(`/${encodeURIComponent(teamId)}/pieces/${encodeURIComponent(pieceId)}/stop`);
  }

  redirectCodingPiece(teamId: string, pieceId: string, guidance: string): Promise<CodingTeam> {
    return this.changeCodingTeam(`/${encodeURIComponent(teamId)}/pieces/${encodeURIComponent(pieceId)}/redirect`, { guidance });
  }

  // #315: MiniMax H3 video clips (plugins/video-generation).
  async generateVideo(req: { prompt: string; seconds?: number; aspect?: VideoAspect; firstFrameBase64?: string }): Promise<VideoJob> {
    const body = await this.requestJson<{ job: VideoJob }>("/video/generate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(req),
    });
    return body.job;
  }

  async listVideoJobs(): Promise<VideoJob[]> {
    return (await this.requestJson<{ jobs: VideoJob[] }>("/video/jobs")).jobs;
  }

  async cancelVideoJob(id: string): Promise<void> {
    await this.requestJson(`/video/jobs/${encodeURIComponent(id)}/cancel`, { method: "POST" });
  }

  async listVideos(): Promise<VideoMeta[]> {
    return (await this.requestJson<{ videos: VideoMeta[] }>("/videos")).videos;
  }

  // Fetched with the admin header (a bare <video src> can't send it); the caller makes an object URL.
  async getVideoBlob(id: string): Promise<Blob> {
    const res = await fetch(`${this.baseUrl}/videos/${encodeURIComponent(id)}`, { headers: this.headers() });
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
    return res.blob();
  }

  async getHealth(): Promise<{ ok: boolean; ttsProvider?: string; model?: string }> {
    return this.requestJson("/health");
  }

  async getDoctor(): Promise<DoctorReport> {
    const res = await fetch(`${this.baseUrl}/doctor`, { headers: this.headers() });
    if (!res.ok && res.status !== 503) {
      throw new Error(`Doctor request failed (${res.status})`);
    }
    return (await res.json()) as DoctorReport;
  }

  async getPerformanceStatus(sessionId?: string): Promise<Record<string, unknown>> {
    const q = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : "";
    return this.requestJson(`/perf/status${q}`);
  }

  async getResourcesStatus(): Promise<Record<string, unknown>> {
    return this.requestJson("/resources/status");
  }

  async getGamingStatus(): Promise<{ gamingAppRunning: boolean; matchedProcesses?: string[] }> {
    return this.requestJson("/gaming/status");
  }

  async listSessions(query = ""): Promise<ManaSessionSummary[]> {
    const q = query ? `?q=${encodeURIComponent(query)}` : "";
    const data = await this.requestJson<{
      sessions?: { sessionId: string; name?: string | null; updatedAt?: string | null; turnCount?: number }[];
    }>(`/sessions${q}`);
    return (data.sessions ?? []).map(({ sessionId, name, updatedAt, turnCount }) => ({
      id: sessionId,
      title: name || sessionId,
      updatedAt: updatedAt ?? undefined,
      turnCount,
    }));
  }

  async getSessionDetail(sessionId: string, limit = 60): Promise<{
    sessionId: string;
    recentTurns: ChatTurn[];
  }> {
    const { turns } = await this.requestJson<{ turns: (Partial<ChatTurn> | null)[] }>(
      `/sessions/${encodeURIComponent(sessionId)}/turns?limit=${limit}`
    );
    const recentTurns = turns.filter((turn): turn is ChatTurn =>
      typeof turn?.user === "string" && typeof turn.assistant === "string"
    );
    return { sessionId, recentTurns };
  }

  async exportSession(sessionId: string, format: "markdown" | "json" = "markdown"): Promise<string> {
    const res = await fetch(
      `${this.baseUrl}/sessions/${encodeURIComponent(sessionId)}/export?format=${format}`,
      { headers: this.headers() }
    );
    if (!res.ok) throw new Error(`Export failed (${res.status})`);
    return res.text();
  }

  async deleteSession(sessionId: string): Promise<void> {
    await this.requestJson(`/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" });
  }

  async forkSession(sessionId: string, turnAt: string): Promise<{ sessionId: string }> {
    return this.requestJson(`/sessions/${encodeURIComponent(sessionId)}/fork`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ turnAt }),
    });
  }

  async truncateSessionTurns(sessionId: string, keepTurns: number): Promise<void> {
    await this.requestJson(`/sessions/${encodeURIComponent(sessionId)}/truncate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ keepTurns }),
    });
  }

  async preflightDocumentAttachments(
    documents: string[],
    sessionId: string,
    signal?: AbortSignal
  ): Promise<DocumentPreflight> {
    if (documents.length > MAX_REPLY_FILES) {
      throw new Error(`You can attach up to ${MAX_REPLY_FILES} files per message.`);
    }
    return this.requestJson("/documents/preflight", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ documents, sessionId }),
      signal,
    });
  }

  async streamReply(
    payload: {
      message: string;
      sessionId?: string;
      presetId?: string | null;
      thinkingLevel?: string;
      imageBase64?: string;
      images?: string[];
      documents?: string[];
      labelAudioSpeakers?: boolean;
    },
    onEvent: (ev: ReplyStreamEvent) => void,
    signal?: AbortSignal
  ): Promise<void> {
    const { documents, imageBase64, images } = payload;
    if (images && images.length > MAX_REPLY_IMAGES) {
      throw new Error(`You can attach up to ${MAX_REPLY_IMAGES} images per message.`);
    }
    if (documents && documents.length > MAX_REPLY_FILES) {
      throw new Error(`You can attach up to ${MAX_REPLY_FILES} files per message.`);
    }
    if (documents?.length && !payload.sessionId?.trim()) {
      throw new Error("Document attachments need a chat session.");
    }

    const body = JSON.stringify({
      text: payload.message,
      ...(payload.sessionId ? { sessionId: payload.sessionId } : {}),
      ...(payload.presetId !== undefined ? { presetId: payload.presetId } : {}),
      ...(payload.thinkingLevel ? { thinkLevel: payload.thinkingLevel } : {}),
      ...(images?.length ? { images } : imageBase64 ? { image: imageBase64 } : {}),
      ...(documents?.length ? { documents, requireDocumentApproval: true } : {}),
      ...(documents?.length && payload.labelAudioSpeakers ? { labelAudioSpeakers: true } : {}),
      source: "typed",
    });
    // Match Express's JSON limit so callers can keep the draft and remove attachments.
    if ((images?.length || imageBase64 || documents?.length) &&
      new TextEncoder().encode(body).byteLength > REPLY_BODY_LIMIT_BYTES) {
      throw new Error("This message and its attachments are too large. Try smaller images or fewer attachments.");
    }

    const res = await fetch(`${this.baseUrl}/reply/stream`, {
      method: "POST",
      headers: this.headers({ "Content-Type": "application/json" }),
      body,
      signal,
    });
    if (!res.ok || !res.body) {
      throw new Error(`Reply stream failed (${res.status})`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    const emitLine = (line: string) => {
      if (!line.trim()) return;
      let event: ReplyStreamEvent;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      onEvent(event);
    };
    let buffer = "";
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? "";
        for (const line of lines) emitLine(line);
      }
      emitLine(buffer + decoder.decode());
    } catch (error) {
      await reader.cancel().catch(() => {});
      throw error;
    } finally {
      reader.releaseLock();
    }
  }

  async synthesize(text: string): Promise<ArrayBuffer> {
    const res = await fetch(`${this.baseUrl}/synthesize`, {
      method: "POST",
      headers: this.headers({ "Content-Type": "application/json" }),
      body: JSON.stringify({ text }),
    });
    if (!res.ok) throw new Error(`Synthesize failed (${res.status})`);
    return res.arrayBuffer();
  }

  async transcribeAudio(audioBlob: Blob): Promise<{ text: string; reply?: string }> {
    const form = new FormData();
    form.append("file", audioBlob, "mic.wav");
    const res = await fetch(`${this.baseUrl}/transcribe`, {
      method: "POST",
      headers: this.headers(),
      body: form,
    });
    if (!res.ok) throw new Error(`Transcribe failed (${res.status})`);
    return (await res.json()) as { text: string; reply?: string };
  }

  async getModelStatus(): Promise<Record<string, unknown> & { embedder?: EmbedderStatus }> {
    return this.requestJson("/models/status");
  }

  async setEmbedderDevice(device: "cpu" | "gpu"): Promise<Record<string, unknown> & { embedder?: EmbedderStatus }> {
    return this.requestJson("/models/embedder-device", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ device }),
    });
  }

  async setModelProfile(profile: string): Promise<void> {
    await this.requestJson("/models/active-profile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ profile }),
    });
  }

  async setModelPath(path: string, profile?: string): Promise<void> {
    await this.requestJson("/models/path", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path, profile }),
    });
  }

  async scanModelsOnBackend(roots?: string[]): Promise<Record<string, unknown>> {
    return this.requestJson("/models/scan", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ roots }),
    });
  }

  async getMemoryFacts(): Promise<{ facts: Record<string, unknown>[] }> {
    return this.requestJson("/admin/memory/facts");
  }

  async getMemoryWorkspace(): Promise<MemoryWorkspace> {
    return this.requestJson("/admin/memory/workspace");
  }

  async getMemoryWorkspaceSkill(name: string): Promise<{ name: string; body: string }> {
    return this.requestJson(`/admin/memory/workspace/skills/${encodeURIComponent(name)}`);
  }

  async confirmMemoryInference(id: string): Promise<void> {
    await this.requestJson(`/admin/memory/workspace/${encodeURIComponent(id)}/confirm`, { method: "POST" });
  }

  async archiveMemoryFact(key: string): Promise<void> {
    await this.requestJson(`/admin/memory/facts/${encodeURIComponent(key)}/archive`, {
      method: "POST",
    });
  }

  async setMemoryFactVisibility(key: string, visibility: MemoryVisibility): Promise<void> {
    await this.requestJson(`/admin/memory/facts/${encodeURIComponent(key)}/visibility`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ visibility }),
    });
  }

  async getMemoryScope(): Promise<MemoryScopeStatus> {
    return this.requestJson("/api/memory/scope");
  }

  async setMemoryScopeMode(mode: MemoryScopeMode): Promise<MemoryScopeStatus> {
    return this.requestJson("/api/memory/scope", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode }),
    });
  }

  async getMemoryGraph(): Promise<{ nodes: unknown[]; edges: unknown[] }> {
    return this.requestJson("/admin/memory/graph");
  }

  async getVaultStatus(): Promise<Record<string, unknown>> {
    return this.requestJson("/admin/memory/vault");
  }

  async syncVault(): Promise<Record<string, unknown>> {
    return this.requestJson("/admin/memory/vault/sync", { method: "POST" });
  }

  async triggerMemoryMaintenance(): Promise<Record<string, unknown>> {
    return this.requestJson("/admin/memory/maintenance/run", { method: "POST" });
  }

  async startDeepResearch(topic: string): Promise<Record<string, unknown>> {
    return this.requestJson("/research/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ topic }),
    });
  }

  async getDeepResearchJob(jobId: string): Promise<Record<string, unknown>> {
    return this.requestJson(`/research/${encodeURIComponent(jobId)}`);
  }

  async getPlugins(): Promise<{ plugins: Record<string, unknown>[] }> {
    return this.requestJson("/plugins");
  }

  async setPluginEnabled(key: string, enabled: boolean): Promise<void> {
    await this.requestJson(`/plugins/${encodeURIComponent(key)}/enabled`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled }),
    });
  }

  async getSkills(): Promise<{ skills: Record<string, unknown>[] }> {
    return this.requestJson("/skills");
  }

  async getPresets(): Promise<{ presets: Record<string, unknown>[] }> {
    return this.requestJson("/presets");
  }

  async getApprovals(): Promise<{ pending: Record<string, unknown>[] }> {
    return this.requestJson("/approvals/pending");
  }

  async getOwnVoiceProfile(): Promise<{ enrolled: boolean }> {
    return this.requestJson("/voice-profile");
  }

  async enrollOwnVoice(filePath: string): Promise<{ status: "pending"; requestIds: string[] } | { status: "enrolled" }> {
    return this.requestJson("/voice-profile/enroll", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ filePath }),
    });
  }

  async clearOwnVoiceProfile(): Promise<{ enrolled: boolean }> {
    return this.requestJson("/voice-profile", { method: "DELETE" });
  }

  async decideApproval(id: string, approved: boolean): Promise<void> {
    await this.requestJson(`/approvals/${encodeURIComponent(id)}/decide`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ decision: approved ? "allow-once" : "deny" }),
    });
  }

  async getBackgroundTasks(): Promise<{ tasks: BackgroundTask[] }> {
    return this.requestJson("/background-tasks");
  }

  async startAttachmentBatch(
    payload: { documents: string[]; sessionId: string; requestId: string; prompt: string },
    signal?: AbortSignal,
  ): Promise<{ status: "pending"; requestIds: string[] } | { status: "started"; taskId: string }> {
    return this.requestJson("/background-tasks/attachment-batch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal,
    });
  }

  async getAttachmentBatchReport(id: string): Promise<AttachmentBatchReport> {
    return this.requestJson(`/background-tasks/${encodeURIComponent(id)}/report`);
  }

  async cancelBackgroundTask(id: string): Promise<void> {
    await this.requestJson(`/background-tasks/${encodeURIComponent(id)}/cancel`, { method: "POST" });
  }

  // #491: hold a run at its next step so I can take over, then hand it back.
  async pauseBackgroundTask(id: string): Promise<void> {
    await this.requestJson(`/background-tasks/${encodeURIComponent(id)}/pause`, { method: "POST" });
  }

  async resumeBackgroundTask(id: string, note?: string): Promise<void> {
    await this.requestJson(`/background-tasks/${encodeURIComponent(id)}/resume`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ note }),
    });
  }

  async getEditorProposals(): Promise<{ proposals: Record<string, unknown>[] }> {
    return this.requestJson("/editors/workspace/proposals");
  }

  async getBrowserActivity(): Promise<BrowserAutomationActivity> {
    return this.requestJson("/browser-automation/activity");
  }

  async getBrowserPreviewTabs(): Promise<BrowserPreviewTabs> {
    return this.requestJson("/browser/preview-tabs");
  }

  async getBrowserPreviewFrame(sessionId: string, tabId: string, signal?: AbortSignal): Promise<BrowserPreviewFrame> {
    const query = new URLSearchParams({ sessionId, tabId });
    return this.requestJson(`/browser/preview-frame?${query}`, { signal });
  }

  async getBrowserSiteTest(): Promise<Record<string, unknown>> {
    return this.requestJson("/browser-automation/site-test");
  }

  async stopBrowserAutomation(): Promise<void> {
    await this.requestJson("/browser/close", { method: "POST" });
  }

  async takeOverBrowser(): Promise<{ token: string }> {
    return this.requestJson("/browser/manual/start", { method: "POST" });
  }

  async getBrowserManualFrame(token: string): Promise<BrowserManualFrame> {
    return this.requestJson("/browser/manual/frame", { headers: { "X-Mana-Manual-Token": token } });
  }

  async handBackBrowser(token: string): Promise<void> {
    await this.requestJson("/browser/manual/done", {
      method: "POST",
      headers: { "X-Mana-Manual-Token": token },
    });
  }

  async sendBrowserInput(token: string, payload: { action: "click"; x: number; y: number; button: "left" | "right" }): Promise<void> {
    await this.requestJson("/browser/manual/input", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Mana-Manual-Token": token },
      body: JSON.stringify(payload),
    });
  }

  async getMood(): Promise<{ summary?: string; valence?: number }> {
    return this.requestJson("/mood");
  }

  async getAgentActivity(): Promise<{
    runId?: string | null;
    running?: boolean;
    steps?: { label?: string; description?: string; status?: string }[];
    planSteps?: TaskChecklistStep[];
  }> {
    return this.requestJson("/agent/activity");
  }

  async getDesktopControlStatus(sessionId?: string): Promise<DesktopControlStatus> {
    const q = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : "";
    return this.requestJson(`/desktop-control/status${q}`);
  }

  async setDesktopControlEnabled(sessionId: string | undefined, enabled: boolean): Promise<DesktopControlStatus> {
    return this.requestJson("/desktop-control/enable", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: sessionId || "default", enabled }),
    });
  }

  async setDesktopControlAppAllowed(
    sessionId: string | undefined,
    app: string,
    allow: boolean,
  ): Promise<DesktopControlStatus> {
    return this.requestJson("/desktop-control/allow-app", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: sessionId || "default", app, allow }),
    });
  }

  async pauseDesktopControl(sessionId?: string, reason = "user_input"): Promise<DesktopControlStatus> {
    return this.requestJson("/desktop-control/pause", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: sessionId || "default", reason }),
    });
  }

  async resumeDesktopControl(sessionId?: string): Promise<DesktopControlStatus> {
    return this.requestJson("/desktop-control/resume", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: sessionId || "default" }),
    });
  }

  async stopDesktopControl(sessionId?: string, reason = "escape_key"): Promise<DesktopControlStatus> {
    return this.requestJson("/desktop-control/stop", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: sessionId || "default", reason }),
    });
  }

  async getMcpHealth(probe = false): Promise<McpHealthReport> {
    const q = probe ? "?probe=1" : "";
    return this.requestJson(`/mcp-clients/health${q}`);
  }

  async getMcpServers(): Promise<{ servers: McpServerStatus[] }> {
    return this.requestJson("/mcp-clients/servers");
  }

  async checkMcpServer(id: string): Promise<{ ok: boolean; server: McpServerStatus }> {
    return this.requestJson(`/mcp-clients/servers/${encodeURIComponent(id)}/check`, {
      method: "POST",
    });
  }

  async disconnectMcpServer(id: string): Promise<{ ok: boolean; server: McpServerStatus }> {
    return this.requestJson(`/mcp-clients/servers/${encodeURIComponent(id)}/disconnect`, {
      method: "POST",
    });
  }

  async removeMcpServer(id: string): Promise<void> {
    await this.requestJson(`/mcp-clients/servers/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  }

  async getConnectors(): Promise<{ ok: boolean; connectors: ConnectorItem[] }> {
    return this.requestJson("/connectors");
  }

  async registerMcpServer(payload: {
    name: string;
    transport: McpServerTransport;
    allowedTools: string[];
  }): Promise<{ status: string; requestId?: string; serverId?: string }> {
    return this.requestJson("/mcp-clients/servers", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  }

  async startMcpOAuth(id: string): Promise<{
    ok: boolean;
    authorizationUrl: string;
    redirectUri: string;
    auth: McpServerAuthStatus | null;
  }> {
    return this.requestJson(`/mcp-clients/servers/${encodeURIComponent(id)}/oauth/start`, {
      method: "POST",
    });
  }

  async disconnectMcpOAuth(id: string): Promise<{ ok: boolean; server: McpServerStatus }> {
    return this.requestJson(`/mcp-clients/servers/${encodeURIComponent(id)}/oauth/disconnect`, {
      method: "POST",
    });
  }

  async getPluginStore(): Promise<PluginStoreResponse> {
    return this.requestJson("/plugins/store");
  }

  async installPlugin(
    sourceType: "github" | "local",
    urlOrPath: string,
  ): Promise<PluginInstallResult> {
    return this.requestJson("/plugins/store/install", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceType, urlOrPath }),
    });
  }

  async uninstallPlugin(name: string): Promise<{ success: boolean; name: string }> {
    return this.requestJson("/plugins/store/uninstall", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    });
  }

  async toggleStorePlugin(
    name: string,
    enabled: boolean,
  ): Promise<{ success: boolean; name: string; enabled: boolean }> {
    return this.requestJson("/plugins/store/toggle", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, enabled }),
    });
  }
}
