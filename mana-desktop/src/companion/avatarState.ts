import type { AvatarStateName } from "../types/mana";

/**
 * Ported from windows-native-launcher/AvatarStateArbiter.cs (#661):
 * Resolves the active companion state across speech emotion, activities,
 * and idle/listening priorities.
 */
export class AvatarStateArbiter {
  private profile = "default";
  private background = 0;

  setWorkload(profile: string, background: number) {
    this.profile = ["fast", "quality", "coding", "background"].includes(profile) ? profile : "default";
    this.background = Number.isSafeInteger(background) && background > 0 ? background : 0;
  }

  cue(suspended = false) {
    if (suspended) return { badge: "", tilt: 0, smile: 0 };
    const busy = this.background > 0;
    const label = this.profile === "default" ? "" : this.profile;
    const badge = [label, busy ? this.background + (this.background === 1 ? " task" : " tasks") : ""].filter(Boolean).join(" · ");
    if (this.resolve() !== "idle") return { badge, tilt: 0, smile: 0 };
    if (busy || this.profile === "background") return { badge, tilt: -2, smile: 0.08 };
    switch (this.profile) {
      case "fast": return { badge, tilt: 2, smile: 0.22 };
      case "quality": return { badge, tilt: 1, smile: 0.12 };
      case "coding": return { badge, tilt: -1.5, smile: 0.04 };
      default: return { badge, tilt: 0, smile: 0 };
    }
  }

  private readonly activeFlags = new Set<AvatarStateName>();
  private speechState: AvatarStateName = "idle";
  private doneUntilMs = 0;
  private touchState: AvatarStateName | null = null;
  private touchUntilMs = 0;

  setSpeech(state: AvatarStateName) {
    this.speechState = state;
  }

  setActivity(flag: AvatarStateName, active: boolean) {
    if (active) {
      this.activeFlags.add(flag);
    } else {
      this.activeFlags.delete(flag);
    }
  }

  pulseDone(durationMs = 2200, nowMs = Date.now()) {
    this.doneUntilMs = nowMs + durationMs;
  }

  cancelTouch() {
    this.touchState = null;
  }

  pulseTouchReaction(state: AvatarStateName, durationMs = 1400, nowMs = Date.now()) {
    this.touchState = state;
    this.touchUntilMs = nowMs + durationMs;
  }

  resolve(nowMs = Date.now()): AvatarStateName {
    if (this.speechState !== "idle") {
      return this.speechState;
    }
    if (this.touchState && nowMs < this.touchUntilMs) {
      return this.touchState;
    }
    if (nowMs < this.doneUntilMs) {
      return "done";
    }
    const priority: AvatarStateName[] = [
      "talking",
      "excited",
      "sad",
      "angry",
      "disgusted",
      "working",
      "thinking",
      "waiting",
      "listening",
      "dreaming",
    ];
    for (const candidate of priority) {
      if (this.activeFlags.has(candidate)) {
        return candidate;
      }
    }
    return "idle";
  }
}

export function detectEmotionFromText(text: string): AvatarStateName {
  const lower = text.toLowerCase();
  if (/❤|love|yay|awesome|excited|happy|\^\^|♪/.test(lower)) return "excited";
  if (/sorry|sad|cry|unfortunately|sigh|😢|😭/.test(lower)) return "sad";
  if (/angry|annoyed|ugh|furious|😠/.test(lower)) return "angry";
  if (/gross|ew|disgust|yuck/.test(lower)) return "disgusted";
  return "idle";
}
