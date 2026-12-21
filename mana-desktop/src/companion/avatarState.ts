import type { AvatarStateName } from "../types/mana";

/**
 * Ported from windows-native-launcher/AvatarStateArbiter.cs (#661):
 * Resolves the active companion state across speech emotion, activities,
 * and idle/listening priorities.
 */
export class AvatarStateArbiter {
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
