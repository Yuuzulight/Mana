import { useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import DOMPurify from "dompurify";
import { marked } from "marked";
import {
  MessageSquarePlus,
  Search,
  Pin,
  Trash2,
  Send,
  Square,
  Mic,
  MicOff,
  FileCode2,
  Globe,
  Brain,
  Telescope,
  ListTodo,
  Stethoscope,
  Settings as SettingsIcon,
  Sparkles,
  GitBranch,
  RotateCcw,
  Pencil,
  PanelRightClose,
  Maximize2,
  Clapperboard,
} from "lucide-react";
import { ManaBackendClient, MAX_ATTACHMENT_BATCH_FILES, MAX_REPLY_IMAGES } from "./api/backendClient";
import { refreshBackgroundTasks } from "./api/backgroundTasks";
import {
  checkForUpdates,
  emitCompanionState,
  getAudioDevices,
  getBackendConnection,
  getHardwareProfile,
  getLive2DStatus,
  getMigrationStatus,
  getServiceStatus,
  getSettings,
  isTauriRuntime,
  saveSettings,
  setCompanionVisible,
  setDesktopControlGuard,
} from "./api/tauriBridge";
import { applyThemePreset } from "./theme/presets";
import { detectArtifactsInMarkdown } from "./utils/artifactDetector";
import { detectEmotionFromText } from "./companion/avatarState";
import { StreamingTtsQueue } from "./voice/voicePipeline";
import { StartupOverlay } from "./components/StartupOverlay";
import { AttachmentCitationReply } from "./components/AttachmentCitations";
import { ArtifactsPanel } from "./components/ArtifactsPanel";
import { BrowserToolPanel } from "./components/BrowserToolPanel";
import { VideosPanel } from "./components/VideosPanel";
import { MemoryAndResearchPanel } from "./components/MemoryAndResearchPanel";
import { TasksAndProposalsPanel } from "./components/TasksAndProposalsPanel";
import { DoctorPanel } from "./components/DoctorPanel";
import { SettingsView } from "./components/SettingsView";
import { AvatarCard } from "./components/AvatarCard";
import { TaskProgressCard, normalizeChecklistSteps } from "./components/TaskProgressCard";
import { PinnedTaskCard } from "./components/LiveTaskCard";
import { DesktopControlBar } from "./components/DesktopControlBar";
import {
  ChatMinimap,
  buildMinimapEntries,
  resolveVisibleTurnReply,
  resolveVisibleTurnSteps,
} from "./components/ChatMinimap";
import { FirstRunWizard } from "./onboarding/FirstRunWizard";
import { ChatAttachmentPicker, ChatAttachmentStrip, isAudioAttachment, useChatAttachments } from "./components/ChatAttachments";
import { clipboardImageFiles } from "./utils/chatAttachmentImage";
import { useArcanaSnipHistory } from "./utils/arcanaSnipHistory";
import type { AttachmentCitation } from "./types/attachmentCitation";
import type {
  AudioDevicesReport,
  ChatTurn,
  DesktopControlStatus,
  DetectedArtifact,
  HardwareProfile,
  Live2DStatus,
  ManaSessionSummary,
  ManaSettings,
  MigrationStatus,
  ServiceRowStatus,
  TaskChecklistStep,
} from "./types/mana";

type RailTab = "artifacts" | "browser" | "videos" | "memory" | "research" | "tasks" | "doctor" | "settings";

export default function App() {
  const clientRef = useRef(new ManaBackendClient());
  const ttsQueueRef = useRef(new StreamingTtsQueue(clientRef.current));
  const abortRef = useRef<AbortController | null>(null);
  const unsavedSessionRef = useRef<string | null>(null);
  const attachmentBatchRequestRef = useRef<{ draftKey: string; requestId: string } | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const transcriptRef = useRef<HTMLDivElement | null>(null);
  const turnRefs = useRef<(HTMLDivElement | null)[]>([]);
  const highlightTimerRef = useRef<number | null>(null);

  const [settings, setSettings] = useState<ManaSettings | null>(null);
  const [services, setServices] = useState<ServiceRowStatus[]>([]);
  const [showStartup, setShowStartup] = useState(false);
  const [showWizard, setShowWizard] = useState(false);
  const [hardware, setHardware] = useState<HardwareProfile | null>(null);
  const [audioDevices, setAudioDevices] = useState<AudioDevicesReport | null>(null);
  const [migrationStatus, setMigrationStatus] = useState<MigrationStatus | null>(null);
  const [live2dStatus, setLive2dStatus] = useState<Live2DStatus | null>(null);

  const [sessions, setSessions] = useState<ManaSessionSummary[]>([]);
  const [sessionSearch, setSessionSearch] = useState("");
  const [activeSessionId, setActiveSessionId] = useState<string | undefined>(undefined);
  const [turns, setTurns] = useState<ChatTurn[]>([]);
  const [streamingText, setStreamingText] = useState("");
  const [streamingPlanSteps, setStreamingPlanSteps] = useState<TaskChecklistStep[]>([]);
  // #1541: background tasks she pinned during the reply being streamed.
  const [streamingTaskWidgets, setStreamingTaskWidgets] = useState<string[]>([]);
  const [streamingToolSteps, setStreamingToolSteps] = useState<TaskChecklistStep[]>([]);
  const [isReplying, setIsReplying] = useState(false);
  const [isCheckingAttachments, setIsCheckingAttachments] = useState(false);
  const [inputText, setInputText] = useState("");
  const [thinkingLevel, setThinkingLevel] = useState("auto");
  const [modelProfile, setModelProfile] = useState("default");
  const [moodSummary, setMoodSummary] = useState<string>("calm, attentive");
  const [micActive, setMicActive] = useState(false);
  const attachments = useChatAttachments();
  const arcanaSnips = useArcanaSnipHistory();
  const [awaitingDocumentApproval, setAwaitingDocumentApproval] = useState(false);
  const [labelAudioSpeakers, setLabelAudioSpeakers] = useState(false);
  const [awaitingBatchApproval, setAwaitingBatchApproval] = useState(false);
  const [attachmentSendError, setAttachmentSendError] = useState("");
  const [desktopControlStatus, setDesktopControlStatus] = useState<DesktopControlStatus | null>(null);
  const [activeTurnIndex, setActiveTurnIndex] = useState(0);
  const [highlightedTurnIndex, setHighlightedTurnIndex] = useState<number | null>(null);

  const [railTab, setRailTab] = useState<RailTab | null>(null);
  const [approvalsRefresh, setApprovalsRefresh] = useState(0);
  // Bumped to open Settings > General and run an update check there.
  const [updateCheckNonce, setUpdateCheckNonce] = useState(0);
  const [selectedArtifactId, setSelectedArtifactId] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    async function boot() {
      try {
        const [conn, s, svc, hw, aud, mig, l2d] = await Promise.allSettled([
          getBackendConnection(),
          isTauriRuntime() ? getSettings() : Promise.reject("web"),
          getServiceStatus(),
          isTauriRuntime() ? getHardwareProfile() : Promise.reject("web"),
          isTauriRuntime() ? getAudioDevices() : Promise.reject("web"),
          isTauriRuntime() ? getMigrationStatus() : Promise.reject("web"),
          isTauriRuntime() ? getLive2DStatus() : Promise.reject("web"),
        ]);

        if (!active) return;
        if (conn.status === "fulfilled") {
          clientRef.current.configure(conn.value.baseUrl, conn.value.launcherKey);
        }
        if (s.status === "fulfilled") {
          setSettings(s.value);
          applyThemePreset(s.value.themePreset, s.value.accentHex);
          if (s.value.railToolPinned && s.value.railTool) {
            setRailTab(s.value.railTool as RailTab);
          }
          if (!s.value.firstRunWizardDismissed) {
            setShowWizard(true);
          }
          // Startup check: only surfaces Settings when there is something to install.
          if (s.value.autoCheckUpdates) {
            void checkForUpdates()
              .then((r) => {
                if (active && r.updateAvailable) {
                  setRailTab("settings");
                  setUpdateCheckNonce((n) => n + 1);
                }
              })
              .catch(() => {});
          }
        } else {
          applyThemePreset("mana");
        }
        if (svc.status === "fulfilled") {
          setServices(svc.value);
          if (svc.value.some((r) => r.status === "starting")) {
            setShowStartup(true);
          }
        }
        if (hw.status === "fulfilled") setHardware(hw.value);
        if (aud.status === "fulfilled") setAudioDevices(aud.value);
        if (mig.status === "fulfilled") setMigrationStatus(mig.value);
        if (l2d.status === "fulfilled") setLive2dStatus(l2d.value);
      } catch {
        applyThemePreset("mana");
      }
    }
    void boot();
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    const u1 = listen<ServiceRowStatus[]>("service-status", (ev) => {
      setServices(ev.payload);
      if (ev.payload.every((s) => s.status !== "starting")) {
        void loadSessions();
        void refreshMood();
      }
    });
    const u2 = listen<{ action?: string }>("tray-action", (ev) => {
      const act = ev.payload?.action;
      if (act === "setup_wizard") setShowWizard(true);
      else if (act === "open_doctor") setRailTab("doctor");
      else if (act === "open_settings") setRailTab("settings");
      else if (act === "check_updates") {
        setRailTab("settings");
        setUpdateCheckNonce((n) => n + 1);
      }
    });
    const u3 = listen<{ text?: string }>("quick-entry-submit", (ev) => {
      if (ev.payload?.text) void handleSend(ev.payload.text);
    });
    const u4 = listen("live2d-updated", () => {
      void getLive2DStatus().then((status) => {
        setLive2dStatus(status);
        setSettings((current) => current && { ...current, activeAvatarSlug: status.activeAvatarSlug });
      }).catch(() => {});
    });
    const u5 = listen<{ reason?: string }>("mana://desktop-control-interrupt", (ev) => {
      const reason = ev.payload?.reason || "user_input";
      const req =
        reason === "escape_key"
          ? clientRef.current.stopDesktopControl(activeSessionId, reason)
          : clientRef.current.pauseDesktopControl(activeSessionId, reason);
      void req.then(setDesktopControlStatus).catch(() => {});
    });
    return () => {
      void u1.then((f) => f());
      void u2.then((f) => f());
      void u3.then((f) => f());
      void u4.then((f) => f());
      void u5.then((f) => f());
    };
  }, [activeSessionId]);

  useEffect(() => {
    let active = true;
    const refresh = () => {
      void clientRef.current
        .getDesktopControlStatus(activeSessionId)
        .then((s) => {
          if (active) setDesktopControlStatus(s);
        })
        .catch(() => {});
    };
    refresh();
    const timer = window.setInterval(refresh, 3000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [activeSessionId]);

  useEffect(() => {
    const armed = Boolean(desktopControlStatus?.enabled && !desktopControlStatus?.paused);
    void setDesktopControlGuard(armed).catch(() => {});
  }, [desktopControlStatus?.enabled, desktopControlStatus?.paused]);

  const loadSessions = async (query = sessionSearch) => {
    try {
      const list = await clientRef.current.listSessions(query.length >= 3 ? query : "");
      setSessions(list);
    } catch {
      // backend still warming up
    }
  };

  const refreshMood = async () => {
    try {
      const m = await clientRef.current.getMood();
      if (m.summary) setMoodSummary(m.summary);
    } catch {
      // ignore
    }
  };

  const selectSession = async (id: string) => {
    if (abortRef.current) return;
    setAwaitingDocumentApproval(false);
    setActiveSessionId(id);
    try {
      const detail = await clientRef.current.getSessionDetail(id);
      setTurns(detail.recentTurns ?? []);
    } catch {
      setTurns([]);
    }
  };

  const handleUpdateSettings = async (next: ManaSettings) => {
    setSettings(next);
    applyThemePreset(next.themePreset, next.accentHex);
    if (isTauriRuntime()) {
      await saveSettings(next);
    }
  };

  const handleSend = async (overrideText?: string) => {
    const fromDraft = overrideText === undefined;
    const prompt = (overrideText ?? inputText).trim();
    const draftImages = fromDraft ? attachments.images : [];
    const draftFiles = fromDraft ? attachments.files : [];
    const hasAttachments = draftImages.length > 0 || draftFiles.length > 0;
    if ((!prompt && !hasAttachments) || abortRef.current) return;
    if (draftImages.some((image) => !image.dataUrl)) {
      setAttachmentSendError("Please wait for the images to finish preparing.");
      return;
    }
    const images = draftImages.flatMap((image) => image.dataUrl ? [image.dataUrl] : []);
    const fileGroup = draftFiles.every(isAudioAttachment) ? "audio"
      : draftFiles.some(isAudioAttachment) ? "files" : "documents";
    const sharedGroups = [draftFiles.length ? fileGroup : "", images.length ? "images" : ""].filter(Boolean);
    const displayPrompt = prompt || `Shared ${sharedGroups.join(" and ")}`;
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setAttachmentSendError("");
    if (fromDraft) setAwaitingDocumentApproval(false);
    let optimisticTurn: ChatTurn | null = null;
    let streamError: string | undefined;
    let receivedFinal = false;
    let fullReply = "";
    let resolvedSession = activeSessionId ?? (unsavedSessionRef.current ??= crypto.randomUUID());
    let savedTurnAt: string | undefined;
    let chosenExpression: string | undefined;
    let latestPlanSteps: TaskChecklistStep[] = [];
    let latestToolSteps: TaskChecklistStep[] = [];
    let latestTaskWidgets: string[] = [];
    let latestAttachmentCitations: AttachmentCitation[] | undefined;

    try {
      if (draftFiles.length > 0) {
        setIsCheckingAttachments(true);
        const preflight = await clientRef.current.preflightDocumentAttachments(draftFiles, resolvedSession, ctrl.signal);
        if (preflight.status === "pending") {
          setAwaitingDocumentApproval(true);
          return;
        }
        setIsCheckingAttachments(false);
      }
      if (ctrl.signal.aborted) return;
      if (fromDraft && !hasAttachments) setInputText("");
      setIsReplying(true);
      setStreamingText("");
      setStreamingPlanSteps([]);
      setStreamingTaskWidgets([]);
      setStreamingToolSteps([]);
      ttsQueueRef.current.reset();
      const turn: ChatTurn = { user: displayPrompt, assistant: "" };
      optimisticTurn = turn;
      setTurns((prev) => [...prev, turn]);
      void emitCompanionState({ state: "thinking" });
      await clientRef.current.streamReply(
        {
          message: prompt,
          sessionId: resolvedSession,
          presetId: settings?.activePresetId ?? null,
          thinkingLevel,
          ...(images.length ? { images } : {}),
          ...(draftFiles.length ? { documents: draftFiles } : {}),
          ...(labelAudioSpeakers && draftFiles.some(isAudioAttachment) ? { labelAudioSpeakers: true } : {}),
        },
        (ev) => {
          if (ev.sessionId) resolvedSession = ev.sessionId;
          if (ev.expression) chosenExpression = ev.expression;
          if (ev.type === "task_widget" && ev.taskId) {
            if (!latestTaskWidgets.includes(ev.taskId)) {
              latestTaskWidgets = [...latestTaskWidgets, ev.taskId];
              setStreamingTaskWidgets(latestTaskWidgets);
            }
          } else if (ev.type === "task_steps" && Array.isArray(ev.steps)) {
            latestPlanSteps = normalizeChecklistSteps(ev.steps);
            setStreamingPlanSteps(latestPlanSteps);
          } else if (ev.type === "tool") {
            const title = String(ev.description || ev.label || ev.name || "").trim();
            if (title) {
              const nextStatus: TaskChecklistStep["status"] =
                ev.phase === "start" || ev.status === "running" || ev.status === "waiting"
                  ? "in_progress"
                  : ev.ok === false || ev.status === "failed"
                    ? "failed"
                    : "done";
              let matchIdx = -1;
              for (let i = latestToolSteps.length - 1; i >= 0; i--) {
                if (latestToolSteps[i].title === title) {
                  matchIdx = i;
                  break;
                }
              }
              latestToolSteps =
                matchIdx >= 0
                  ? latestToolSteps.map((s, i) => (i === matchIdx ? { ...s, status: nextStatus } : s))
                  : [...latestToolSteps, { title, status: nextStatus }];
              setStreamingToolSteps(latestToolSteps);
            }
          } else if (ev.type === "final") {
            receivedFinal = true;
            if (ev.error) {
              streamError = ev.error;
              return;
            }
            if (ev.turnAt) savedTurnAt = ev.turnAt;
            if (ev.attachmentCitations?.length) latestAttachmentCitations = ev.attachmentCitations;
            if (Array.isArray(ev.taskWidgets) && ev.taskWidgets.length > 0) {
              latestTaskWidgets = ev.taskWidgets;
              setStreamingTaskWidgets(latestTaskWidgets);
            }
            if (Array.isArray(ev.planSteps) && ev.planSteps.length > 0) {
              latestPlanSteps = normalizeChecklistSteps(ev.planSteps);
              setStreamingPlanSteps(latestPlanSteps);
            }
            if (ev.reply) {
              fullReply = ev.reply;
              setStreamingText(fullReply);
            }
          } else if (ev.type === "sentence" || ev.sentence) {
            const chunk = ev.text ?? ev.sentence;
            if (chunk) {
              fullReply += (fullReply ? " " : "") + chunk;
              setStreamingText(fullReply);
              ttsQueueRef.current.enqueueSentence(chunk);
            }
          } else if (ev.reply) {
            fullReply = ev.reply;
            setStreamingText(fullReply);
          }
        },
        ctrl.signal
      );

      if (ctrl.signal.aborted && !receivedFinal) throw new DOMException("Reply cancelled", "AbortError");
      if (streamError) throw new Error(streamError);
      if (!receivedFinal && hasAttachments) {
        throw new Error("The reply ended before Mana finished. Check the chat before trying again.");
      }

      const finalizedSteps =
        latestPlanSteps.length > 0
          ? latestPlanSteps
          : latestToolSteps.length > 1
            ? latestToolSteps
            : undefined;

      setTurns((prev) => prev.map((previous) => (
        previous === optimisticTurn ? {
          user: displayPrompt,
          assistant: fullReply,
          expression: chosenExpression,
          ...(savedTurnAt ? { at: savedTurnAt } : {}),
          ...(finalizedSteps ? { planSteps: finalizedSteps } : {}),
          ...(latestTaskWidgets.length > 0 ? { taskWidgets: latestTaskWidgets } : {}),
          ...(latestAttachmentCitations ? { attachmentCitations: latestAttachmentCitations } : {}),
        } : previous
      )));
      if (fromDraft && hasAttachments) {
        attachments.removeSent(draftImages, draftFiles);
        setLabelAudioSpeakers(false);
        setInputText((current) => current === inputText ? "" : current);
      }
      if (resolvedSession !== activeSessionId) {
        unsavedSessionRef.current = null;
        setActiveSessionId(resolvedSession);
      }
      const mood = detectEmotionFromText(fullReply);
      void emitCompanionState({ state: mood !== "idle" ? mood : "done" });
      void loadSessions();
    } catch (err) {
      const aborted = (err as Error).name === "AbortError";
      const message = err instanceof Error ? err.message : String(err);
      if (hasAttachments || !optimisticTurn) {
        if (optimisticTurn) setTurns((prev) => prev.filter((turn) => turn !== optimisticTurn));
        if (!aborted) setAttachmentSendError(message);
      } else if (!aborted) {
        setTurns((prev) => prev.map((turn) => turn === optimisticTurn
          ? { user: displayPrompt, assistant: `Error reaching local backend: ${message}` }
          : turn));
      }
    } finally {
      setIsCheckingAttachments(false);
      setIsReplying(false);
      setStreamingText("");
      setStreamingPlanSteps([]);
      setStreamingTaskWidgets([]);
      setStreamingToolSteps([]);
      abortRef.current = null;
      messagesEndRef.current?.scrollIntoView?.({ behavior: "smooth" });
    }
  };

  const handleAttachmentBatch = async () => {
    const documents = attachments.files;
    if (documents.length === 0 || documents.length > MAX_ATTACHMENT_BATCH_FILES || abortRef.current) return;
    const prompt = inputText.trim();
    const sessionId = activeSessionId ?? (unsavedSessionRef.current ??= crypto.randomUUID());
    const draftKey = JSON.stringify([sessionId, documents, prompt]);
    const previous = attachmentBatchRequestRef.current;
    const requestId = previous?.draftKey === draftKey ? previous.requestId : crypto.randomUUID();
    attachmentBatchRequestRef.current = { draftKey, requestId };
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setIsCheckingAttachments(true);
    setAttachmentSendError("");
    setAwaitingDocumentApproval(false);
    setAwaitingBatchApproval(false);
    try {
      const result = await clientRef.current.startAttachmentBatch({ documents, prompt, sessionId, requestId }, ctrl.signal);
      if (result.status === "pending") {
        setAwaitingBatchApproval(true);
        return;
      }
      attachments.removeSent([], documents);
      if (attachments.images.length === 0) setInputText(current => current === inputText ? "" : current);
      attachmentBatchRequestRef.current = null;
      setRailTab("tasks");
      void refreshBackgroundTasks();
    } catch (error) {
      if (!ctrl.signal.aborted) setAttachmentSendError(error instanceof Error ? error.message : String(error));
    } finally {
      abortRef.current = null;
      setIsCheckingAttachments(false);
    }
  };

  const handleStopBargeIn = () => {
    abortRef.current?.abort();
    ttsQueueRef.current.stopBargeIn();
  };

  useEffect(() => {
    turnRefs.current.length = turns.length;
    setActiveTurnIndex((prev) => {
      if (turns.length === 0) return 0;
      if (prev >= turns.length) return turns.length - 1;
      return prev;
    });
  }, [turns.length]);

  useEffect(() => {
    setActiveTurnIndex(turns.length > 0 ? turns.length - 1 : 0);
    setHighlightedTurnIndex(null);
  }, [activeSessionId]);

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current);
      }
    };
  }, []);

  const updateActiveTurnFromScroll = () => {
    const el = transcriptRef.current;
    if (!el || turns.length === 0) return;
    if (el.scrollTop + el.clientHeight >= el.scrollHeight - 24) {
      setActiveTurnIndex(turns.length - 1);
      return;
    }
    const anchorY = el.scrollTop + Math.max(48, el.clientHeight * 0.25);
    let current = 0;
    for (let i = 0; i < turns.length; i += 1) {
      const node = turnRefs.current[i];
      if (node && node.offsetTop <= anchorY) {
        current = i;
      }
    }
    setActiveTurnIndex(current);
  };

  const handleJumpToTurn = (index: number) => {
    const clamped = Math.max(0, Math.min(turns.length - 1, index));
    setActiveTurnIndex(clamped);
    setHighlightedTurnIndex(clamped);
    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current);
    }
    highlightTimerRef.current = window.setTimeout(() => {
      setHighlightedTurnIndex(null);
    }, 1200);
    const node = turnRefs.current[clamped];
    if (node && typeof node.scrollIntoView === "function") {
      node.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  };

  const minimapEntries = useMemo(
    () => buildMinimapEntries(turns, { isReplying, streamingText, sessionId: activeSessionId }),
    [turns, isReplying, streamingText, activeSessionId]
  );

  const artifacts = useMemo(() => {
    const collected: DetectedArtifact[] = [];
    for (const t of turns) {
      const visible = resolveVisibleTurnReply(t);
      if (visible) {
        collected.push(...detectArtifactsInMarkdown(visible, activeSessionId, collected));
      }
    }
    return collected;
  }, [turns, activeSessionId]);

  const filteredSessions = useMemo(() => {
    const q = sessionSearch.trim().toLowerCase();
    const pinned = new Set(settings?.pinnedChats ?? []);
    const list = q
      ? sessions.filter((s) => (s.title || s.id).toLowerCase().includes(q))
      : sessions;
    return [...list].sort((a, b) => Number(pinned.has(b.id)) - Number(pinned.has(a.id)));
  }, [sessions, sessionSearch, settings]);

  const togglePin = async (id: string) => {
    if (!settings) return;
    const set = new Set(settings.pinnedChats);
    if (set.has(id)) set.delete(id);
    else set.add(id);
    await handleUpdateSettings({ ...settings, pinnedChats: [...set] });
  };

  const greetingName = settings?.userName ? `, ${settings.userName}` : "";

  const activeAvatar = useMemo(() => {
    if (!live2dStatus?.avatars.length) return null;
    return (
      live2dStatus.avatars.find(
        (a) => a.slug === (settings?.activeAvatarSlug ?? live2dStatus.activeAvatarSlug)
      ) ?? live2dStatus.avatars[0]
    );
  }, [live2dStatus, settings?.activeAvatarSlug]);
  const activeAvatarPreviewUrl = activeAvatar?.previewImageUrl ?? null;

  const framing = settings?.avatarFraming || "waist";
  const sidebarAvatarImgClass =
    framing === "bust"
      ? "w-full h-full object-cover object-top scale-125 origin-top transition-transform"
      : framing === "full"
      ? "w-full h-full object-contain transition-transform"
      : "w-full h-full object-cover object-top scale-105 origin-top transition-transform";

  const cycleAvatarFraming = () => {
    if (!settings) return;
    const order = ["bust", "waist", "full"];
    const next = order[(order.indexOf(framing) + 1) % order.length];
    void handleUpdateSettings({ ...settings, avatarFraming: next });
  };

  return (
    <div className="h-screen w-screen flex overflow-hidden bg-[var(--mana-bg)] text-[var(--mana-text)] text-xs">
      {showStartup && (
        <StartupOverlay services={services} onDismiss={() => setShowStartup(false)} />
      )}
      {showWizard && settings && (
        <FirstRunWizard
          client={clientRef.current}
          settings={settings}
          backendStarting={services.some((service) => service.key === "backend" && service.status === "starting")}
          onUpdateSettings={handleUpdateSettings}
          onClose={() => setShowWizard(false)}
        />
      )}

      {/* Left Sidebar: Live Avatar Mini-Card + Session List */}
      <aside className="w-64 shrink-0 border-r border-[var(--mana-border)] bg-[var(--mana-panel)] flex flex-col">
        <div className="p-2.5 border-b border-[var(--mana-border)]">
          <div className="rounded-xl border border-[var(--mana-border)] bg-[var(--mana-panel2)]/50 overflow-hidden">
            <div className="h-44 relative flex items-end justify-center overflow-hidden bg-gradient-to-b from-[var(--mana-accent)]/15 to-[var(--mana-panel2)]">
              {activeAvatar ? (
                <AvatarCard
                  status={live2dStatus}
                  avatar={activeAvatar}
                  framing={framing}
                  fallbackClassName={sidebarAvatarImgClass}
                />
              ) : (
                <div className="w-16 h-16 mb-12 rounded-full bg-[var(--mana-accent)]/20 border border-[var(--mana-accent)] flex items-center justify-center">
                  <Sparkles className="w-7 h-7 text-[var(--mana-accent)]" />
                </div>
              )}
              <button
                type="button"
                onClick={cycleAvatarFraming}
                className="absolute top-1.5 right-1.5 p-1 rounded bg-[var(--mana-panel)]/85 border border-[var(--mana-border)] text-[var(--mana-muted)] hover:text-[var(--mana-text)]"
                title={`Avatar framing: ${framing} (click to cycle)`}
                aria-label="Cycle avatar framing"
              >
                <Maximize2 className="w-3 h-3" />
              </button>
            </div>
            <div className="px-2.5 py-2 bg-[var(--mana-panel)] border-t border-[var(--mana-border)] flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="font-semibold text-sm truncate">Mana</div>
                <div className="text-[11px] text-[var(--mana-muted)] truncate">{moodSummary}</div>
              </div>
              <button
                type="button"
                onClick={() => {
                  if (!settings) return;
                  const next = !settings.showAvatar;
                  void handleUpdateSettings({ ...settings, showAvatar: next });
                  void setCompanionVisible(next);
                }}
                className="px-2 py-1 rounded bg-[var(--mana-panel2)] border border-[var(--mana-border)] text-[10px] shrink-0"
                title="Toggle floating companion"
              >
                {settings?.showAvatar ? "Avatar On" : "Avatar Off"}
              </button>
            </div>
          </div>
        </div>

        <div className="p-2.5 space-y-2 border-b border-[var(--mana-border)]">
          <button
            type="button"
            onClick={() => {
              if (abortRef.current) return;
              unsavedSessionRef.current = null;
              attachmentBatchRequestRef.current = null;
              setAwaitingBatchApproval(false);
              setAwaitingDocumentApproval(false);
              setActiveSessionId(undefined);
              setTurns([]);
            }}
            className="w-full flex items-center justify-center gap-1.5 py-2 rounded-lg bg-[var(--mana-accent)] text-white font-medium hover:opacity-90"
          >
            <MessageSquarePlus className="w-3.5 h-3.5" /> New Chat
          </button>
          <div className="relative">
            <Search className="w-3.5 h-3.5 absolute left-2.5 top-2 text-[var(--mana-muted)]" />
            <input
              type="text"
              value={sessionSearch}
              onChange={(e) => {
                setSessionSearch(e.target.value);
                if (e.target.value.length >= 3 || e.target.value.length === 0) {
                  void loadSessions(e.target.value);
                }
              }}
              placeholder="Search chats..."
              className="w-full pl-8 pr-2 py-1.5 rounded-lg bg-[var(--mana-panel2)] border border-[var(--mana-border)]"
            />
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-2 space-y-1">
          {filteredSessions.map((s) => {
            const active = s.id === activeSessionId;
            const pinned = settings?.pinnedChats.includes(s.id);
            return (
              <div
                key={s.id}
                onClick={() => void selectSession(s.id)}
                className={`group flex items-center justify-between gap-1 px-2.5 py-2 rounded-lg cursor-pointer ${
                  active
                    ? "bg-[var(--mana-panel2)] border border-[var(--mana-accent)]/50 font-semibold"
                    : "hover:bg-[var(--mana-panel2)]"
                }`}
              >
                <span className="truncate flex-1">{s.title || s.id}</span>
                <div className="hidden group-hover:flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      void togglePin(s.id);
                    }}
                    className={pinned ? "text-[var(--mana-accent)]" : "text-[var(--mana-muted)]"}
                    title="Pin chat"
                  >
                    <Pin className="w-3 h-3" />
                  </button>
                  <button
                    type="button"
                    onClick={async (e) => {
                      e.stopPropagation();
                      await clientRef.current.deleteSession(s.id);
                      await loadSessions();
                    }}
                    className="text-[var(--mana-muted)] hover:text-red-400"
                    title="Delete chat"
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                </div>
              </div>
            );
          })}
          {filteredSessions.length === 0 && (
            <div className="text-center text-[var(--mana-muted)] py-6">No saved chats yet.</div>
          )}
        </div>
      </aside>

      {/* Center Chat Workspace */}
      <main className={`flex-1 flex-col min-w-0 ${railTab === "settings" ? "hidden" : "flex"}`}>
        <header className="h-12 px-4 border-b border-[var(--mana-border)] bg-[var(--mana-panel)] flex items-center justify-between gap-3">
          <div className="font-semibold text-sm truncate">
            {activeSessionId ? `Chat · ${activeSessionId}` : `Mana Local Companion`}
          </div>
          <div className="flex items-center gap-2">
            <select
              aria-label="Thinking level"
              value={thinkingLevel}
              onChange={(e) => setThinkingLevel(e.target.value)}
              className="px-2 py-1 rounded bg-[var(--mana-panel2)] border border-[var(--mana-border)] text-[11px]"
            >
              <option value="auto">Thinking: Auto</option>
              <option value="off">Thinking: Fast</option>
              <option value="deep">Thinking: Deep (s1)</option>
            </select>
            <select
              aria-label="Chat model profile"
              value={modelProfile}
              onChange={async (e) => {
                setModelProfile(e.target.value);
                try {
                  await clientRef.current.setModelProfile(e.target.value);
                } catch {
                  // offline ignore
                }
              }}
              className="px-2 py-1 rounded bg-[var(--mana-panel2)] border border-[var(--mana-border)] text-[11px]"
            >
              <option value="default">Profile: Default (9B)</option>
              <option value="fast">Profile: Fast (1.7B/4B)</option>
              <option value="quality">Profile: Quality (9B/14B)</option>
              <option value="coding">Profile: Coding (14B)</option>
            </select>
          </div>
        </header>

        <div className="flex-1 flex min-h-0 relative">
          <div
            ref={transcriptRef}
            onScroll={updateActiveTurnFromScroll}
            className="flex-1 overflow-y-auto p-5 space-y-4"
          >
            {turns.length === 0 && (
              <div className="h-full flex flex-col items-center justify-center text-center max-w-md mx-auto space-y-2">
                {activeAvatarPreviewUrl && (
                  <img
                    src={activeAvatarPreviewUrl}
                    alt={activeAvatar?.slug || "Mana avatar"}
                    className="w-44 h-44 object-contain mb-1"
                  />
                )}
                <div className="text-lg font-semibold">Good to see you{greetingName}~</div>
                <p className="text-[var(--mana-muted)]">
                  Ask anything, paste code or HTML for Folio artifacts, run Deep Research, or talk hands-free with local Whisper &amp; Qwen3-TTS.
                </p>
              </div>
            )}

            {turns.map((turn, idx) => {
              const { at } = turn;
              const isLast = idx === turns.length - 1;
              const replyText = resolveVisibleTurnReply(
                turn,
                isLast && isReplying && streamingText ? streamingText : undefined
              );
              const visibleSteps = resolveVisibleTurnSteps(turn);
              const html = DOMPurify.sanitize(marked.parse(replyText || "", { async: false }) as string);
              const turnArtifacts = detectArtifactsInMarkdown(replyText || "", activeSessionId);
              const checklistSteps =
                isLast && isReplying
                  ? streamingPlanSteps.length > 0
                    ? streamingPlanSteps
                    : streamingToolSteps
                  : turn.planSteps && turn.planSteps.length > 0
                    ? turn.planSteps
                    : visibleSteps && visibleSteps.length > 1
                      ? normalizeChecklistSteps(visibleSteps)
                      : [];
              const pinnedTasks = isLast && isReplying ? streamingTaskWidgets : turn.taskWidgets ?? [];
              const isHighlighted = highlightedTurnIndex === idx;

              return (
                <div
                  key={idx}
                  ref={(el) => {
                    turnRefs.current[idx] = el;
                  }}
                  data-turn-index={idx}
                  className={`space-y-2.5 rounded-2xl transition-colors ${
                    isHighlighted ? "ring-1 ring-[var(--mana-accent)]/60 bg-[var(--mana-accent)]/5 p-2 -m-2" : ""
                  }`}
                >
                <div className="flex justify-end">
                  <div className="max-w-[78%] px-3.5 py-2.5 rounded-2xl rounded-br-sm bg-[var(--mana-user-bubble)] text-[var(--mana-text)] shadow-sm">
                    <div className="whitespace-pre-wrap">{turn.user}</div>
                  </div>
                </div>

                {(replyText || (isLast && isReplying) || checklistSteps.length > 0 || pinnedTasks.length > 0) && (
                  <div className="flex flex-col items-start gap-2">
                    {checklistSteps.length > 0 && <TaskProgressCard steps={checklistSteps} />}
                    {pinnedTasks.map((taskId) => (
                      <PinnedTaskCard key={taskId} client={clientRef.current} taskId={taskId} />
                    ))}
                    {(replyText || (isLast && isReplying)) && (
                      <div className="group max-w-[82%] px-3.5 py-2.5 rounded-2xl rounded-bl-sm bg-[var(--mana-bubble)] text-[var(--mana-text)] shadow-sm space-y-2">
                      {replyText ? (
                        <AttachmentCitationReply
                          html={html}
                          citations={turn.attachmentCitations}
                          client={clientRef.current}
                          sessionId={activeSessionId}
                        />
                      ) : (
                        <span className="text-[var(--mana-muted)] animate-pulse">Thinking...</span>
                      )}

                      {turnArtifacts.length > 0 && (
                        <div className="flex flex-wrap gap-1.5 pt-1">
                          {turnArtifacts.map((art) => (
                            <button
                              key={art.id}
                              type="button"
                              onClick={() => {
                                const match = artifacts.find((a) => a.title === art.title && a.content === art.content);
                                if (match) setSelectedArtifactId(match.id);
                                setRailTab("artifacts");
                              }}
                              className="flex items-center gap-1 px-2 py-1 rounded bg-[var(--mana-panel)] border border-[var(--mana-border)] text-[11px] hover:border-[var(--mana-accent)]"
                            >
                              <FileCode2 className="w-3 h-3 text-[var(--mana-accent)]" />
                              Open {art.title}
                            </button>
                          ))}
                        </div>
                      )}

                      <div className="hidden group-hover:flex items-center gap-2 pt-1 text-[10px] text-[var(--mana-muted)]">
                        <button
                          type="button"
                          onClick={() => setInputText(turn.user)}
                          className="flex items-center gap-0.5 hover:text-[var(--mana-text)]"
                        >
                          <Pencil className="w-3 h-3" /> Edit
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleSend(turn.user)}
                          className="flex items-center gap-0.5 hover:text-[var(--mana-text)]"
                        >
                          <RotateCcw className="w-3 h-3" /> Regenerate
                        </button>
                        {activeSessionId && at && (
                          <button
                            type="button"
                            disabled={isReplying}
                            onClick={async () => {
                              try {
                                const forked = await clientRef.current.forkSession(activeSessionId, at);
                                await loadSessions();
                                await selectSession(forked.sessionId);
                              } catch (error) {
                                const message = error instanceof Error ? error.message : String(error);
                                setAttachmentSendError(`Couldn't branch this chat. ${message}`);
                              }
                            }}
                            className="flex items-center gap-0.5 hover:text-[var(--mana-text)]"
                          >
                            <GitBranch className="w-3 h-3" /> Branch
                          </button>
                        )}
                      </div>
                    </div>
                    )}
                  </div>
                )}
              </div>
            );
            })}
            <div ref={messagesEndRef} />
          </div>
          <ChatMinimap
            entries={minimapEntries}
            activeIndex={activeTurnIndex}
            onSelectTurn={handleJumpToTurn}
          />
        </div>

        {/* Desktop GUI Control (#1333) */}
        <DesktopControlBar
          status={desktopControlStatus}
          onToggleEnabled={(enabled) => {
            void clientRef.current
              .setDesktopControlEnabled(activeSessionId, enabled)
              .then(setDesktopControlStatus)
              .catch(() => {});
          }}
          onPause={() => {
            void clientRef.current
              .pauseDesktopControl(activeSessionId, "user_takeover")
              .then(setDesktopControlStatus)
              .catch(() => {});
          }}
          onResume={() => {
            void clientRef.current
              .resumeDesktopControl(activeSessionId)
              .then(setDesktopControlStatus)
              .catch(() => {});
          }}
          onStop={() => {
            void clientRef.current
              .stopDesktopControl(activeSessionId, "escape_key")
              .then(setDesktopControlStatus)
              .catch(() => {});
          }}
          onAllowApp={(app) => {
            void clientRef.current
              .setDesktopControlAppAllowed(activeSessionId, app, true)
              .then(setDesktopControlStatus)
              .catch(() => {});
          }}
          onRevokeApp={(app) => {
            void clientRef.current
              .setDesktopControlAppAllowed(activeSessionId, app, false)
              .then(setDesktopControlStatus)
              .catch(() => {});
          }}
        />

        {/* Composer */}
        <div className="p-3 border-t border-[var(--mana-border)] bg-[var(--mana-panel)]">
          <ChatAttachmentStrip
            images={attachments.images}
            files={attachments.files}
            onRemoveImage={attachments.removeImage}
            onRemoveFile={(path) => {
              attachments.removeFile(path);
              if (!attachments.files.some((file) => file !== path && isAudioAttachment(file))) {
                setLabelAudioSpeakers(false);
              }
              setAwaitingDocumentApproval(false);
              setAwaitingBatchApproval(false);
            }}
            disabled={isReplying || isCheckingAttachments}
          />
          {attachments.files.some(isAudioAttachment) && (
            <label className="mb-2 flex items-center gap-2 text-xs text-[var(--mana-muted)]">
              <input
                type="checkbox"
                checked={labelAudioSpeakers}
                disabled={isReplying || isCheckingAttachments}
                onChange={(event) => setLabelAudioSpeakers(event.target.checked)}
              />
              Label speakers locally in attached audio
            </label>
          )}
          {(awaitingDocumentApproval || awaitingBatchApproval) && (
            <div className="mb-2 flex flex-wrap items-center gap-2 text-[11px]">
              <p role="status">
                {awaitingDocumentApproval
                  ? `Approve ${attachments.files.some(isAudioAttachment) ? "file" : "document"} access in Tasks, then send this draft again.`
                  : "Approve file access in Tasks, then start the background analysis again."}
              </p>
              <button
                type="button"
                className="rounded border border-[var(--mana-border)] px-2 py-1 text-[var(--mana-accent)]"
                onClick={() => {
                  setRailTab("tasks");
                  setApprovalsRefresh((version) => version + 1);
                }}
              >Review approvals</button>
            </div>
          )}
          {attachments.error && <p role="alert" className="mb-2 text-[var(--mana-warn)]">{attachments.error}</p>}
          {attachmentSendError && <p role="alert" className="mb-2 text-[var(--mana-warn)]">{attachmentSendError}</p>}
          {attachments.files.length > MAX_ATTACHMENT_BATCH_FILES ? (
            <p className="mb-2 text-[11px] text-[var(--mana-muted)]">
              Background analysis accepts up to {MAX_ATTACHMENT_BATCH_FILES} files.
            </p>
          ) : attachments.files.length > 0 && (
            <button
              type="button"
              disabled={isReplying || isCheckingAttachments}
              onClick={() => void handleAttachmentBatch()}
              title="Use the attached files and draft instructions for a local report in Tasks"
              className="mb-2 flex items-center gap-1.5 rounded border border-[var(--mana-border)] px-2 py-1.5 text-[11px] text-[var(--mana-accent)] hover:border-[var(--mana-accent)] disabled:opacity-50"
            >
              <ListTodo className="w-3.5 h-3.5" /> Analyze files in background
            </button>
          )}
          <div className="flex items-end gap-2">
            <ChatAttachmentPicker
              onImages={attachments.addImages}
              onFiles={(paths) => {
                attachments.addFiles(paths);
                setAwaitingDocumentApproval(false);
                setAwaitingBatchApproval(false);
              }}
              disabled={isReplying || isCheckingAttachments}
            />
            <button
              type="button"
              onClick={() => setMicActive((m) => !m)}
              className={`p-2 rounded-lg border ${
                micActive
                  ? "bg-red-500/20 border-red-400 text-red-400"
                  : "bg-[var(--mana-panel2)] border-[var(--mana-border)]"
              }`}
              title={micActive ? "Mute microphone" : "Listen hands-free"}
            >
              {micActive ? <Mic className="w-4 h-4" /> : <MicOff className="w-4 h-4" />}
            </button>
            <textarea
              value={inputText}
              onChange={(e) => setInputText(e.target.value)}
              onPaste={(event) => {
                if (abortRef.current) return;
                const files = clipboardImageFiles(event.clipboardData);
                if (!files.length) return;
                event.preventDefault();
                attachments.addImages(files);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void handleSend();
                }
              }}
              placeholder="Message Mana... (Enter to send, Shift+Enter for newline)"
              rows={2}
              className="flex-1 resize-none px-3 py-2 rounded-xl bg-[var(--mana-panel2)] border border-[var(--mana-border)] focus:outline-none focus:border-[var(--mana-accent)]"
            />
            {isReplying ? (
              <button
                type="button"
                onClick={handleStopBargeIn}
                className="p-2.5 rounded-xl bg-red-500 text-white hover:opacity-90"
                title="Stop / Barge-in"
              >
                <Square className="w-4 h-4" />
              </button>
            ) : (
              <button
                type="button"
                onClick={() => void handleSend()}
                className="p-2.5 rounded-xl bg-[var(--mana-accent)] text-white hover:opacity-90 disabled:opacity-50"
                aria-label={isCheckingAttachments ? "Checking file access" : "Send"}
                title={isCheckingAttachments ? "Checking file access" : "Send"}
                disabled={isCheckingAttachments}
              >
                <Send className="w-4 h-4" />
              </button>
            )}
          </div>
        </div>
      </main>

      {/* Expandable Tool Drawer */}
      {railTab && (
        <section
          className={`${
            railTab === "settings" ? "flex-1 min-w-0" : "w-96"
          } shrink-0 border-l border-[var(--mana-border)] bg-[var(--mana-panel)] flex flex-col transition-all`}
        >
          <div className="h-9 px-3 border-b border-[var(--mana-border)] flex items-center justify-between">
            <span className="font-semibold capitalize">{railTab}</span>
            <button
              type="button"
              onClick={() => setRailTab(null)}
              className="p-1 rounded hover:bg-[var(--mana-panel2)] text-[var(--mana-muted)]"
              title="Close panel"
            >
              <PanelRightClose className="w-4 h-4" />
            </button>
          </div>
          <div className="flex-1 min-h-0 overflow-hidden">
            {railTab === "artifacts" && (
              <ArtifactsPanel
                artifacts={artifacts}
                selectedId={selectedArtifactId}
                onSelect={setSelectedArtifactId}
              />
            )}
            {railTab === "browser" && (
              <BrowserToolPanel
                client={clientRef.current}
                snipHistory={arcanaSnips}
                onAttachImages={attachments.addImages}
                attachmentSlots={MAX_REPLY_IMAGES - attachments.images.length}
                attachmentDisabled={isReplying || isCheckingAttachments}
              />
            )}
            {railTab === "videos" && <VideosPanel client={clientRef.current} />}
            {railTab === "memory" && <MemoryAndResearchPanel client={clientRef.current} mode="memory" />}
            {railTab === "research" && <MemoryAndResearchPanel client={clientRef.current} mode="research" />}
            {railTab === "tasks" && <TasksAndProposalsPanel key={approvalsRefresh} client={clientRef.current} />}
            {railTab === "doctor" && <DoctorPanel client={clientRef.current} />}
            {railTab === "settings" && settings && (
              <SettingsView
                client={clientRef.current}
                settings={settings}
                hardware={hardware}
                audioDevices={audioDevices}
                migrationStatus={migrationStatus}
                onUpdateSettings={handleUpdateSettings}
                checkUpdatesNonce={updateCheckNonce}
                onOpenWizard={() => setShowWizard(true)}
                playPerformance={(performance, signal) => ttsQueueRef.current.playPerformance(performance, signal)}
              />
            )}
          </div>
        </section>
      )}

      {/* Right Icon Tool Rail */}
      <nav
        aria-label="Tool rail"
        className="w-11 shrink-0 border-l border-[var(--mana-border)] bg-[var(--mana-panel)] flex flex-col items-center py-2 gap-2"
      >
        {(
          [
            { id: "tasks", label: "Tasks & Proposals", icon: ListTodo },
            { id: "artifacts", label: "Artifacts (Folio)", icon: FileCode2 },
            { id: "browser", label: "Browser (Arcana)", icon: Globe },
            { id: "videos", label: "Videos (MiniMax H3)", icon: Clapperboard },
            { id: "memory", label: "Memory & Dream Mode", icon: Brain },
            { id: "research", label: "Deep Research", icon: Telescope },
            { id: "doctor", label: "Doctor & Diagnostics", icon: Stethoscope },
            { id: "settings", label: "Settings", icon: SettingsIcon },
          ] as const
        ).map(({ id, label, icon: Icon }) => (
          <button
            key={id}
            type="button"
            onClick={() => setRailTab((cur) => (cur === id ? null : id))}
            title={label}
            aria-label={label}
            className={`p-2 rounded-lg transition-colors ${
              railTab === id
                ? "bg-[var(--mana-accent)] text-white"
                : "text-[var(--mana-muted)] hover:bg-[var(--mana-panel2)] hover:text-[var(--mana-text)]"
            }`}
          >
            <Icon className="w-4 h-4" />
          </button>
        ))}
      </nav>
    </div>
  );
}
