import { invoke } from "@tauri-apps/api/core";
import { isTauriRuntime } from "../api/tauriBridge";
import type { AvatarStateName, InstalledAvatarInfo } from "../types/mana";

const HEADER_SIZE = 20;
const MAX_EDGE = 640;
const IDLE = 0xffffffff;
const MIN_INTERVAL = 50;

interface Frame {
  sessionId: string;
  width: number;
  height: number;
  nextFrameMs: number | null;
  bgra: Uint8Array;
}

function decodeFrame(packet: ArrayBuffer): Frame {
  if (packet.byteLength < HEADER_SIZE) throw new Error("Invalid Sylphira frame.");
  const header = new DataView(packet);
  const session = header.getBigUint64(0, true);
  const delay = header.getUint32(8, true);
  const width = header.getUint32(12, true);
  const height = header.getUint32(16, true);
  if (
    session === 0n ||
    width > MAX_EDGE ||
    height > MAX_EDGE ||
    (width === 0) !== (height === 0) ||
    packet.byteLength !== HEADER_SIZE + width * height * 4
  ) {
    throw new Error("Invalid Sylphira frame.");
  }
  return {
    sessionId: session.toString(),
    width,
    height,
    nextFrameMs: delay === IDLE ? null : Math.max(MIN_INTERVAL, delay),
    bgra: new Uint8Array(packet, HEADER_SIZE),
  };
}

function present(ctx: CanvasRenderingContext2D, frame: Frame) {
  if (!frame.width) return;
  const image = ctx.createImageData(frame.width, frame.height);
  const rgba = image.data;
  // The renderer sends premultiplied BGRA. ImageData uses straight RGBA.
  for (let i = 0; i < rgba.length; i += 4) {
    const alpha = frame.bgra[i + 3];
    if (alpha === 0) continue;
    const factor = 255 / alpha;
    rgba[i] = frame.bgra[i + 2] * factor;
    rgba[i + 1] = frame.bgra[i + 1] * factor;
    rgba[i + 2] = frame.bgra[i] * factor;
    rgba[i + 3] = alpha;
  }
  ctx.putImageData(image, 0, 0);
}

export interface MountedSylphira {
  setInput(input: Partial<{ state: AvatarStateName; open: number; form: number }>): void;
  destroy(): void;
}

export function sylphiraIssue(error: unknown): string {
  return typeof error === "string" ? error : "Sylphira could not display this avatar.";
}

export async function mountSylphira(
  host: HTMLElement,
  avatar: InstalledAvatarInfo,
  framing: string,
  onFailure: (error: unknown) => void,
): Promise<MountedSylphira | null> {
  const format = avatar.format ?? "live2d";
  if (!isTauriRuntime() || (format !== "live2d" && format !== "vrm" && format !== "png")) {
    return null;
  }
  const canvas = document.createElement("canvas");
  canvas.className = "h-full w-full object-contain";
  canvas.setAttribute("aria-hidden", "true");
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  const width = Math.max(1, host.clientWidth || host.parentElement?.clientWidth || 310);
  const height = Math.max(1, host.clientHeight || host.parentElement?.clientHeight || 420);
  const scale = Math.min(MAX_EDGE / Math.max(width, height), 1);
  const frame = decodeFrame(await invoke<ArrayBuffer>("open_sylphira_avatar", {
    slug: avatar.slug,
    width: Math.max(1, Math.floor(width * scale)),
    height: Math.max(1, Math.floor(height * scale)),
    framing: framing === "bust" || framing === "waist" ? framing : "full",
  }));
  const sessionId = frame.sessionId;
  const close = () => void invoke("close_sylphira_avatar", { sessionId }).catch(() => {});
  try {
    canvas.width = frame.width;
    canvas.height = frame.height;
    present(ctx, frame);
    host.appendChild(canvas);
  } catch (error) {
    close();
    throw error;
  }

  let stopped = false;
  let busy = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let dueAt = frame.nextFrameMs === null ? Infinity : performance.now() + frame.nextFrameMs;
  let lastUpdate = performance.now();
  let dirty = false;
  let inputs = { state: "idle" as AvatarStateName, open: 0, form: 0 };

  function schedule() {
    clearTimeout(timer);
    if (stopped || busy || document.hidden) return;
    const target = dirty ? Math.min(dueAt, lastUpdate + MIN_INTERVAL) : dueAt;
    if (!Number.isFinite(target)) return;
    timer = setTimeout(() => void update(), Math.max(0, target - performance.now()));
  }

  async function update() {
    if (stopped || busy || document.hidden) return;
    busy = true;
    dirty = false;
    lastUpdate = performance.now();
    try {
      const next = decodeFrame(await invoke<ArrayBuffer>("update_sylphira_avatar", {
        sessionId,
        ...inputs,
      }));
      if (stopped) return;
      if (next.sessionId !== sessionId || (next.width && (next.width !== canvas.width || next.height !== canvas.height))) {
        throw new Error("Invalid Sylphira frame size or session.");
      }
      dueAt = next.nextFrameMs === null ? Infinity : performance.now() + next.nextFrameMs;
      present(ctx!, next);
    } catch (error) {
      if (!stopped) {
        destroy();
        onFailure(error);
      }
    } finally {
      busy = false;
      schedule();
    }
  }

  function destroy() {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    document.removeEventListener("visibilitychange", schedule);
    canvas.remove();
    close();
  }

  document.addEventListener("visibilitychange", schedule);
  schedule();
  return {
    setInput(partial) {
      const next = { ...inputs, ...partial };
      if (next.state === inputs.state && next.open === inputs.open && next.form === inputs.form) return;
      inputs = next;
      dirty = true;
      schedule();
    },
    destroy,
  };
}
