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

declare global {
  interface Window {
    Live2DCubismCore?: unknown;
  }
}

function loadScriptOnce(src: string): Promise<void> {
  return new Promise((resolve, reject) => {
    if (window.Live2DCubismCore) {
      resolve();
      return;
    }
    const existing = document.querySelector(`script[data-mana-cubism="1"]`);
    if (existing) {
      resolve();
      return;
    }
    const s = document.createElement("script");
    s.src = src;
    s.dataset.manaCubism = "1";
    s.onload = () => resolve();
    s.onerror = () => reject(new Error("Failed to load live2dcubismcore.min.js"));
    document.head.appendChild(s);
  });
}

export class Live2DAvatarBackend implements ManaAvatarBackend {
  readonly format = "live2d" as const;

  private container: HTMLElement | null = null;
  private webCoreUrl: string;
  private destroyPixi: (() => void) | null = null;
  private params: AvatarParams = defaultAvatarParams();
  private expr: Record<string, number> = {};
  private reactions = new TouchReactionController();
  private touchTimes = { down: -Infinity, up: -Infinity, cancel: false };
  private held = false;
  private time = 0;

  constructor(webCoreUrl: string) {
    this.webCoreUrl = webCoreUrl;
  }

  mount(container: HTMLElement): void {
    this.container = container;
  }

  async load(source: string | ManaPuppetModelDef): Promise<void> {
    if (typeof source !== "string") {
      throw new Error("Live2DAvatarBackend expects a model3.json URL");
    }
    if (!this.container) throw new Error("Live2DAvatarBackend is not mounted");

    await loadScriptOnce(this.webCoreUrl);
    const PIXI = await import("pixi.js");
    const { Live2DModel } = await import("pixi-live2d-display");
    (Live2DModel as unknown as { registerTicker: (t: unknown) => void }).registerTicker(
      PIXI.Ticker
    );

    this.destroyPixi?.();
    const width = Math.max(240, this.container.clientWidth || 310);
    const height = Math.max(320, this.container.clientHeight || 420);
    const app = new PIXI.Application({
      width,
      height,
      transparent: true,
      backgroundAlpha: 0,
      antialias: true,
      autoDensity: true,
      resolution: window.devicePixelRatio || 1,
    });
    this.container.innerHTML = "";
    this.container.appendChild(app.view as HTMLCanvasElement);

    const model = await Live2DModel.from(source, { autoInteract: true });
    const scale = Math.min((width - 10) / model.width, (height - 20) / model.height);
    model.scale.set(scale);
    model.x = (width - model.width) / 2;
    model.y = height - model.height;
    app.stage.addChild(model);

    app.ticker.add((delta: number) => {
      const dt = Math.min(0.05, delta / 60);
      this.time += dt;
      this.reactions.step(dt, this.time, this.touchTimes, this.held, false);
      const core = (
        model.internalModel as {
          coreModel?: { setParameterValueById?: (id: string, v: number) => void };
        }
      )?.coreModel;
      if (core?.setParameterValueById) {
        core.setParameterValueById("ParamMouthOpenY", this.params.mouthOpen);
        core.setParameterValueById("ParamMouthForm", this.params.vowel);
        if (this.params.angleX !== 0) core.setParameterValueById("ParamAngleX", this.params.angleX);
        if (this.params.angleY !== 0) core.setParameterValueById("ParamAngleY", this.params.angleY);
        if (this.params.angleZ !== 0) core.setParameterValueById("ParamAngleZ", this.params.angleZ);
      }
    });

    this.destroyPixi = () => app.destroy(true);
  }

  setParams(partial: Partial<AvatarParams>): void {
    Object.assign(this.params, partial);
    clampAvatarParams(this.params);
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

  act(_action: AvatarActionId, _strength = 1): void {
    // Motions handled via model preset or parameter pulse
  }

  canvasToModel(cssX: number, cssY: number): [number, number] {
    return [cssX, cssY];
  }

  touch(phase: TouchPhase, x: number, y: number): boolean {
    const w = this.container?.clientWidth || 310;
    const h = this.container?.clientHeight || 420;
    // Upper-center face zone claims tactile pokes; outer edges remain draggable
    if (phase === "down") {
      const inFace = x >= w * 0.25 && x <= w * 0.75 && y >= h * 0.16 && y <= h * 0.56;
      if (!inFace) return false;
      const prev = { ...this.touchTimes };
      this.held = true;
      this.touchTimes = { down: this.time, up: -Infinity, cancel: false };
      this.reactions.onDown(prev, this.time, x < w * 0.5 ? "cheek_L" : "cheek_R");
      return true;
    }
    if (!this.held) return false;
    if (phase === "up" || phase === "cancel") {
      this.held = false;
      this.touchTimes = { ...this.touchTimes, up: this.time, cancel: phase === "cancel" };
    }
    return true;
  }

  poke(_x: number, _y: number, _strength = 1): number {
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
  }

  dispose(): void {
    this.destroyPixi?.();
    this.destroyPixi = null;
    if (this.container) this.container.innerHTML = "";
  }
}
