import { CopyReply } from "./components/CopyReply";
import { useChatSelection } from "./utils/useChatSelection";
import { useRailTips } from "./utils/useRailTips";
import { HoldAction } from "./components/HoldAction";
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
  Paperclip,
  PanelRightClose,
  Maximize2,
  Clapperboard,
} from "lucide-react";
import { ManaBackendClient } from "./api/backendClient";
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
import { ArtifactsPanel } from "./components/ArtifactsPanel";
import { BrowserToolPanel } from "./components/BrowserToolPanel";
import { VideosPanel } from "./components/VideosPanel";
import { MemoryAndResearchPanel } from "./components/MemoryAndResearchPanel";
import { TasksAndProposalsPanel } from "./components/TasksAndProposalsPanel";
import { DoctorPanel } from "./components/DoctorPanel";
import { SettingsView } from "./components/SettingsView";
import { SidebarHud, sessionKey, displayMode, visibleDuringChat } from "./components/DesktopHud";
import { HomeWallpaper } from "./components/HomeWallpaper";
import { watchGaming } from "./companion/watchGaming";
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

const tools = [
  { id: "tasks", label: "Tasks & Proposals", icon: ListTodo },
  { id: "artifacts", label: "Artifacts (Folio)", icon: FileCode2 },
  { id: "browser", label: "Browser (Arcana)", icon: Globe },
  { id: "videos", label: "Videos (MiniMax H3)", icon: Clapperboard },
  { id: "memory", label: "Memory & Dream Mode", icon: Brain },
  { id: "research", label: "Deep Research", icon: Telescope },
  { id: "doctor", label: "Doctor & Diagnostics", icon: Stethoscope },
  { id: "settings", label: "Settings", icon: SettingsIcon },
] as const;

export default function App() {
  const tips = useRailTips();
  const clientRef = useRef(new ManaBackendClient());
  const ttsQueueRef = useRef(new StreamingTtsQueue(clientRef.current));
  const abortRef = useRef<AbortController | null>(null);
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
  const { activeSessionId, turns, setTurns, assignSession, selectSession, deleteSession } =
    useChatSelection(clientRef.current, () => abortRef.current?.abort());
  const sessionRead = useRef(0);
  const [streamingText, setStreamingText] = useState("");
  const [streamingPlanSteps, setStreamingPlanSteps] = useState<TaskChecklistStep[]>([]);
  // #1541: background tasks she pinned during the reply being streamed.
  const [streamingTaskWidgets, setStreamingTaskWidgets] = useState<string[]>([]);
  const [streamingToolSteps, setStreamingToolSteps] = useState<TaskChecklistStep[]>([]);
  const [isReplying, setIsReplying] = useState(false);
  const [inputText, setInputText] = useState("");
  const [thinkingLevel, setThinkingLevel] = useState("auto");
  const [modelProfile, setModelProfile] = useState("default");
  const [moodSummary, setMoodSummary] = useState<string>("calm, attentive");
  const [micActive, setMicActive] = useState(false);
  const [pendingImage, setPendingImage] = useState<string | null>(null);
  const [desktopControlStatus, setDesktopControlStatus] = useState<DesktopControlStatus | null>(null);
  const [activeTurnIndex, setActiveTurnIndex] = useState(0);
  const [highlightedTurnIndex, setHighlightedTurnIndex] = useState<number | null>(null);

  const [railTab, setRailTab] = useState<RailTab | null>(null);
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
      if (act === "toggle_click_through") {
        void getSettings().then((s) => handleUpdateSettings({ ...s, avatarClickThrough: !s.avatarClickThrough }));
      } else if (act === "setup_wizard") setShowWizard(true);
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
      void getLive2DStatus().then(setLive2dStatus).catch(() => {});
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
    const request = ++sessionRead.current;
    try {
      const list = await clientRef.current.listSessions(query.length >= 3 ? query : "");
      if (sessionRead.current === request) setSessions(list);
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

  const handleUpdateSettings = async (next: ManaSettings) => {
    setSettings(next);
    applyThemePreset(next.themePreset, next.accentHex);
    if (isTauriRuntime()) {
      await saveSettings(next);
    }
  };

  const handleSend = async (overrideText?: string) => {
    const prompt = (overrideText ?? inputText).trim();
    if (!prompt || isReplying) return;
    if (!overrideText) setInputText("");

    setIsReplying(true);
    setStreamingText("");
    setStreamingPlanSteps([]);
    setStreamingTaskWidgets([]);
    setStreamingToolSteps([]);
    ttsQueueRef.current.reset();
    const ctrl = new AbortController();
    abortRef.current = ctrl;

    const optimisticTurn: ChatTurn = { user: prompt, assistant: "" };
    setTurns((prev) => [...prev, optimisticTurn]);
    void emitCompanionState({ state: "thinking" });

    let fullReply = "";
    let resolvedSession = activeSessionId;
    let chosenExpression: string | undefined;
    let latestPlanSteps: TaskChecklistStep[] = [];
    let latestToolSteps: TaskChecklistStep[] = [];
    let latestTaskWidgets: string[] = [];

    try {
      await clientRef.current.streamReply(
        {
          message: prompt,
          sessionId: activeSessionId,
          presetId: settings?.activePresetId ?? null,
          thinkingLevel,
          imageBase64: pendingImage ?? undefined,
        },
        (ev) => {
          if (ctrl.signal.aborted) return;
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

      if (ctrl.signal.aborted) return;
      const finalizedSteps =
        latestPlanSteps.length > 0
          ? latestPlanSteps
          : latestToolSteps.length > 1
            ? latestToolSteps
            : undefined;

      setTurns((prev) => {
        const copy = [...prev];
        copy[copy.length - 1] = {
          user: prompt,
          assistant: fullReply,
          expression: chosenExpression,
          ...(finalizedSteps ? { planSteps: finalizedSteps } : {}),
          ...(latestTaskWidgets.length > 0 ? { taskWidgets: latestTaskWidgets } : {}),
        };
        return copy;
      });
      if (resolvedSession && resolvedSession !== activeSessionId) {
        assignSession(resolvedSession);
      }
      const mood = detectEmotionFromText(fullReply);
      void emitCompanionState({ state: mood !== "idle" ? mood : "done" });
      void loadSessions();
    } catch (err) {
      if (!ctrl.signal.aborted && (err as Error).name !== "AbortError") {
        setTurns((prev) => {
          const copy = [...prev];
          copy[copy.length - 1] = {
            user: prompt,
            assistant: `Error reaching local backend: ${err instanceof Error ? err.message : String(err)}`,
          };
          return copy;
        });
      }
    } finally {
      setIsReplying(false);
      setStreamingText("");
      setStreamingPlanSteps([]);
      setStreamingTaskWidgets([]);
      setStreamingToolSteps([]);
      setPendingImage(null);
      abortRef.current = null;
      messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
    }
  };

  const handleStopBargeIn = () => {
    abortRef.current?.abort();
    ttsQueueRef.current.stopBargeIn();
    setIsReplying(false);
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
  const [hidden, setHidden] = useState(document.hidden);
  const [nativeGame, setNativeGame] = useState(false);
  const [remoteGame, setRemoteGame] = useState(false);
  const paused = hidden || nativeGame || remoteGame;
  useEffect(() => {
    localStorage.setItem(sessionKey, activeSessionId ?? "");
  }, [activeSessionId]);
  useEffect(() => {
    const visibility = () => setHidden(document.hidden);
    document.addEventListener("visibilitychange", visibility);
    const stop = isTauriRuntime() ? listen<boolean>("presence-game", e => setNativeGame(e.payload)) : null;
    return () => {
      document.removeEventListener("visibilitychange", visibility);
      void stop?.then(unlisten => unlisten());
    };
  }, []);
  useEffect(() => {
    setRemoteGame(false);
    if (settings?.gamingModeDetection) return watchGaming(
      async signal => (await clientRef.current.getGamingStatus(signal)).gamingAppRunning, setRemoteGame);
  }, [settings?.gamingModeDetection]);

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
          onUpdateSettings={handleUpdateSettings}
          onClose={() => setShowWizard(false)}
        />
      )}

      {/* Left Sidebar: Live Avatar Mini-Card + Session List */}
      <aside className="w-64 overflow-y-auto shrink-0 border-r border-[var(--mana-border)] bg-[var(--mana-panel)] flex flex-col">
        <div className="p-2.5 border-b border-[var(--mana-border)]">
          <div className="rounded-xl border border-[var(--mana-border)] bg-[var(--mana-panel2)]/50 overflow-hidden">
            {displayMode(settings).pet && <div className="h-44 relative flex items-end justify-center overflow-hidden bg-gradient-to-b from-[var(--mana-accent)]/15 to-[var(--mana-panel2)]">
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
            </div>}
            <SidebarHud client={clientRef.current} session={activeSessionId} paused={paused} />
            <div className="px-2.5 py-2 bg-[var(--mana-panel)] border-t border-[var(--mana-border)] flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="font-semibold text-sm truncate">Mana</div>
                <div className="text-[11px] text-[var(--mana-muted)] truncate">{moodSummary}</div>
              </div>
              <button
                type="button"
                onClick={() => {
                  if (!settings) return;
                  const next = { ...settings, showAvatar: !displayMode(settings).pet, ringsOnly: false };
                  void handleUpdateSettings(next).then(() => setCompanionVisible(visibleDuringChat(next)));
                }}
                className="px-2 py-1 rounded bg-[var(--mana-panel2)] border border-[var(--mana-border)] text-[10px] shrink-0"
                title="Toggle floating companion"
              >
                {displayMode(settings).pet ? "Pet On" : "Pet Off"}
              </button>
            </div>
          </div>
        </div>

        <div className="p-2.5 space-y-2 border-b border-[var(--mana-border)]">
          <button
            type="button"
            onClick={() => {
              void selectSession();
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
                key={s.id} data-removable
                onClick={() => void selectSession(s.id)}
                className={`group flex items-center justify-between gap-1 px-2.5 py-2 rounded-lg cursor-pointer ${
                  active
                    ? "bg-[var(--mana-panel2)] border border-[var(--mana-accent)]/50 font-semibold"
                    : "hover:bg-[var(--mana-panel2)]"
                }`}
              >
                <span className="truncate flex-1">{s.title || s.id}</span>
                <div className="flex [@media(hover:hover)]:opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 items-center gap-1 shrink-0">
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
                  <HoldAction label="Delete chat"
                    perform={() => deleteSession(s.id)}
                    refresh={async () => {
                      setSessions(current => current.filter(item => item.id !== s.id));
                      await loadSessions();
                    }}>
                    <Trash2 className="w-3 h-3" />
                  </HoldAction>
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
              <option value="background">Profile: Background</option>
            </select>
          </div>
        </header>

        <div className="flex-1 flex min-h-0 relative">
          <HomeWallpaper empty={turns.length === 0} paused={paused} />
          <div
            ref={transcriptRef}
            onScroll={updateActiveTurnFromScroll}
            className="relative flex-1 overflow-y-auto p-5 space-y-4"
          >
            {turns.length === 0 && (
              <div className="h-full flex flex-col items-center justify-center pt-[min(48vh,320px)] text-center max-w-md mx-auto space-y-2">
                <div className="text-lg font-semibold">Good to see you{greetingName}~</div>
                <p className="text-[var(--mana-muted)]">
                  Ask anything, paste code or HTML for Folio artifacts, run Deep Research, or talk hands-free with local Whisper &amp; Qwen3-TTS.
                </p>
              </div>
            )}

            {turns.map((turn, idx) => {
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
                        <div
                          className="prose prose-sm max-w-none break-words"
                          dangerouslySetInnerHTML={{ __html: html }}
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

                      <div className="flex items-center gap-2 pt-1 text-[10px] text-[var(--mana-muted)]">
                        {replyText && <CopyReply text={replyText} />}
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
                        {activeSessionId && (
                          <button
                            type="button"
                            onClick={async () => {
                              const forked = await clientRef.current.forkSession(activeSessionId, idx + 1);
                              await loadSessions();
                              await selectSession(forked.sessionId);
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
          {pendingImage && (
            <div className="mb-2 flex items-center gap-2 text-[11px] text-[var(--mana-muted)]">
              <span>Image attached</span>
              <button type="button" onClick={() => setPendingImage(null)} className="text-red-400">Remove</button>
            </div>
          )}
          <div className="flex items-end gap-2">
            <label className="p-2 rounded-lg bg-[var(--mana-panel2)] border border-[var(--mana-border)] cursor-pointer hover:border-[var(--mana-accent)]" title="Attach image">
              <Paperclip className="w-4 h-4" />
              <input
                type="file"
                accept="image/*"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (!file) return;
                  const reader = new FileReader();
                  reader.onload = () => setPendingImage(String(reader.result));
                  reader.readAsDataURL(file);
                }}
              />
            </label>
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
              <span key={String(micActive)} className="icon-swap">
                {micActive ? <Mic className="w-4 h-4" /> : <MicOff className="w-4 h-4" />}
              </span>
            </button>
            <textarea
              value={inputText}
              onChange={(e) => setInputText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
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
                className="p-2.5 rounded-xl bg-[var(--mana-accent)] text-white hover:opacity-90"
                title="Send"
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
            {railTab === "browser" && <BrowserToolPanel client={clientRef.current} />}
            {railTab === "videos" && <VideosPanel client={clientRef.current} />}
            {railTab === "memory" && <MemoryAndResearchPanel client={clientRef.current} mode="memory" />}
            {railTab === "research" && <MemoryAndResearchPanel client={clientRef.current} mode="research" />}
            {railTab === "tasks" && <TasksAndProposalsPanel client={clientRef.current} />}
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
              />
            )}
          </div>
        </section>
      )}

      {/* Right Icon Tool Rail */}
      <nav
        aria-label="Tool rail"
        className="relative w-11 shrink-0 border-l border-[var(--mana-border)] bg-[var(--mana-panel)] flex flex-col items-center py-2 gap-2"
      >
        {railTab && <span aria-hidden="true" className="rail-marker"
          style={{ transform: `translateY(${tools.findIndex(t => t.id === railTab) * 2.5}rem)` }} />}
        {tools.map(({ id, label, icon: Icon }) => (
          <button
            key={id}
            type="button"
            onClick={() => setRailTab((cur) => (cur === id ? null : id))}
            aria-pressed={railTab === id}
            onMouseEnter={() => tips.show(id)}
            onMouseLeave={tips.hide}
            onFocus={e => { if (e.currentTarget.matches(":focus-visible")) tips.show(id, true); }}
            onBlur={tips.hide}
            onKeyDown={e => { if (e.key === "Escape") tips.hide(); }}
            aria-label={label}
            className={`relative p-2 rounded-lg motion-safe:transition-colors ${
              railTab === id
                ? "text-[var(--mana-on-accent)]"
                : "text-[var(--mana-muted)] hover:bg-[var(--mana-panel2)] hover:text-[var(--mana-text)]"
            }`}
          >
            <Icon className="w-4 h-4" />
            {tips.visible === id && <span role="tooltip" className="rail-tip">{label}</span>}
          </button>
        ))}
      </nav>
    </div>
  );
}
