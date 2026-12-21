import { TouchReactionController } from "./touchReactions";
import {
  clampAvatarParams,
  defaultAvatarParams,
  type AvatarActionId,
  type AvatarParams,
  type ManaAvatarBackend,
  type ManaPuppetModelDef,
  type PlaybackPose,
  type TouchPhase,
  type TouchReactionConfig,
  type TouchReactionEvent,
} from "./types";

export class PngTuberAvatarBackend implements ManaAvatarBackend {
  readonly format = "png" as const;

  private container: HTMLElement | null = null;
  private img: HTMLImageElement | null = null;
  private params: AvatarParams = defaultAvatarParams();
  private expr: Record<string, number> = {};
  private reactions = new TouchReactionController();
  private touchTimes = { down: -Infinity, up: -Infinity, cancel: false };
  private held = false;
  private squish = 0;
  private time = 0;

  mount(container: HTMLElement): void {
    this.container = container;
    const img = document.createElement("img");
    img.className = "w-full h-full object-contain select-none pointer-events-none transition-transform duration-75";
    container.appendChild(img);
    this.img = img;
  }

  async load(source: string | ManaPuppetModelDef): Promise<void> {
    if (typeof source !== "string") return;
    if (this.img) this.img.src = source;
  }

  setParams(partial: Partial<AvatarParams>): void {
    Object.assign(this.params, partial);
    clampAvatarParams(this.params);
    this.updateTransform();
  }

  setExpression(id: string | null, weight = 1): void {
    this.expr = id ? { [id]: weight } : {};
  }

  setTouchReaction(config: TouchReactionConfig | null): void {
    this.reactions.config = config;
  }

  onTouchReaction(cb: (event: TouchReactionEvent) => void): () => void {
    return this.reactions.subscribe(cb);
  }

  act(_action: AvatarActionId): void {
    this.squish = 0.06;
    this.updateTransform();
  }

  canvasToModel(cssX: number, cssY: number): [number, number] {
    return [cssX, cssY];
  }

  touch(phase: TouchPhase, x: number, y: number): boolean {
    const now = performance.now() / 1000;
    this.time = now;
    const w = this.container?.clientWidth || 310;
    const h = this.container?.clientHeight || 420;
    if (phase === "down") {
      if (x < w * 0.2 || x > w * 0.8 || y < h * 0.15 || y > h * 0.65) return false;
      const prev = { ...this.touchTimes };
      this.held = true;
      this.squish = 0.08;
      this.touchTimes = { down: now, up: -Infinity, cancel: false };
      this.reactions.onDown(prev, now, "cheek");
      this.updateTransform();
      return true;
    }
    if (!this.held) return false;
    if (phase === "up" || phase === "cancel") {
      this.held = false;
      this.squish = 0;
      this.touchTimes = { ...this.touchTimes, up: now, cancel: phase === "cancel" };
      this.updateTransform();
    }
    return true;
  }

  poke(): number {
    return 0;
  }

  getPose(): PlaybackPose {
    return {
      params: { ...this.params },
      move: { x: 0, y: 0, s: 1 },
      expr: { ...this.expr },
      timestamp: this.time,
    };
  }

  renderPose(pose: PlaybackPose): void {
    this.params = clampAvatarParams({ ...pose.params });
    this.expr = { ...pose.expr };
    this.updateTransform();
  }

  private updateTransform(): void {
    if (!this.img) return;
    const talkBounce = this.params.mouthOpen > 0.08 ? -3 : 0;
    const sx = 1 + this.squish;
    const sy = 1 - this.squish * 0.8 + (this.params.mouthOpen > 0.08 ? 0.02 : 0);
    const p = this.params;
    const dx = p.angleX * 0.3 + p.bodyX;
    const dy = talkBounce - p.angleY * 0.25 - p.smile * 3 - p.browLY;
    this.img.style.transform = `translate(${dx}px, ${dy}px) rotate(${p.angleZ + p.bodyZ * 0.5}deg) scale(${sx.toFixed(3)}, ${sy.toFixed(3)})`;
  }

  dispose(): void {
    this.img?.remove();
    this.container = null;
    this.img = null;
  }
}
