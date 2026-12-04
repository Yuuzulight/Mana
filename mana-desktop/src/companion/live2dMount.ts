import type { Live2DStatus } from "../types/mana";

declare global {
  interface Window {
    Live2DCubismCore?: unknown;
  }
}

/** How much of the model, from the top, fills the view height. */
const FRAMING_FRACTION: Record<string, number> = { bust: 0.38, waist: 0.62, full: 1 };

export interface MountedLive2D {
  model: { internalModel: unknown };
  ticker: { add: (fn: () => void) => void };
  destroy: () => void;
}

// One shared load: a second caller must wait for the same script, not just see
// its tag. The Live2D library throws at import if the core isn't there yet, and
// the browser caches that failed import for the rest of the page's life.
let coreLoad: Promise<void> | null = null;
function loadScriptOnce(src: string): Promise<void> {
  if (window.Live2DCubismCore) return Promise.resolve();
  coreLoad ??= new Promise<void>((resolve, reject) => {
    const s = document.createElement("script");
    s.src = src;
    s.onload = () => resolve();
    s.onerror = () => {
      coreLoad = null;
      s.remove();
      reject(new Error("Failed to load live2dcubismcore.min.js"));
    };
    document.head.appendChild(s);
  });
  return coreLoad;
}

interface ClippingManager {
  _clippingContextListForMask: unknown[];
  gl?: WebGLRenderingContext;
  initialize(model: unknown, count: number, masks: unknown, maskCounts: unknown, textures: number): void;
  setGL(gl: WebGLRenderingContext): void;
  release(): void;
}

/**
 * The renderer starts with one mask texture, which holds 36 clipping masks.
 * Past that every mask breaks (wrong tints, stray shapes), so give big models
 * enough textures: 32 masks each once there's more than one.
 */
function fitClippingMasks(internalModel: unknown) {
  const im = internalModel as {
    coreModel: { getDrawableCount(): number; getDrawableMasks(): unknown; getDrawableMaskCounts(): unknown };
    renderer: { _clippingManager?: ClippingManager };
  };
  const old = im.renderer._clippingManager;
  const contexts = old?._clippingContextListForMask.length ?? 0;
  if (!old || contexts <= 36) return;
  const cm = new (old.constructor as new () => ClippingManager)();
  const core = im.coreModel;
  cm.initialize(core, core.getDrawableCount(), core.getDrawableMasks(), core.getDrawableMaskCounts(), Math.ceil(contexts / 32));
  if (old.gl) cm.setGL(old.gl);
  old.release();
  im.renderer._clippingManager = cm;
}

/**
 * Renders the Live2D model into `host`, framed as bust, waist or full body.
 * Returns null when the web Cubism Core or the model isn't available.
 */
export async function mountLive2D(
  host: HTMLElement,
  status: Live2DStatus,
  modelUrl: string,
  width: number,
  height: number,
  framing = "full",
): Promise<MountedLive2D | null> {
  if (!status.webCoreInstalled || !status.webCoreUrl) return null;
  await loadScriptOnce(status.webCoreUrl);
  const PIXI = await import("pixi.js");
  const { Live2DModel } = await import("pixi-live2d-display-lipsyncpatch/cubism4");
  (Live2DModel as unknown as { registerTicker: (t: unknown) => void }).registerTicker(PIXI.Ticker);

  const app = new PIXI.Application({
    width,
    height,
    backgroundAlpha: 0,
    antialias: true,
    autoDensity: true,
    resolution: window.devicePixelRatio || 1,
  });
  try {
    const model = await Live2DModel.from(modelUrl, { autoFocus: true, autoHitTest: true });
    fitClippingMasks(model.internalModel);
    const frac = FRAMING_FRACTION[framing] ?? 1;
    const scale = Math.min(width / model.width, height / (model.height * frac));
    model.scale.set(scale);
    model.x = (width - model.width) / 2;
    // Full body sits on the bottom edge; crops pin the head near the top.
    model.y = frac === 1 ? height - model.height : height * 0.04;
    app.stage.addChild(model);
    host.innerHTML = "";
    host.appendChild(app.view as HTMLCanvasElement);
    return { model, ticker: app.ticker, destroy: () => app.destroy(true) };
  } catch (err) {
    app.destroy(true);
    throw err;
  }
}
