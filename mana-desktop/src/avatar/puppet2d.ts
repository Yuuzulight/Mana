import { frameDue } from "./presence";
import {
  SoftPartsRig,
  restOn,
} from "./softParts";
import {
  TouchReactionController,
} from "./touchReactions";
import {
  clampAvatarParams,
  defaultAvatarParams,
  type AvatarActionId,
  type AvatarParams,
  type ManaAvatarBackend,
  type ManaPuppetModelDef,
  type PlaybackPose,
  type PuppetLayerDef,
  type TouchPhase,
  type TouchReactionConfig,
  type TouchReactionEvent,
} from "./types";

interface LatticeLayer {
  def: PuppetLayerDef;
  rest: Float32Array;
  out: Float32Array;
  uv: Float32Array;
  tri: Uint16Array;
  tex: WebGLTexture | null;
  posBuf: WebGLBuffer | null;
  uvBuf: WebGLBuffer | null;
  idxBuf: WebGLBuffer | null;
  vao: WebGLVertexArrayObject | null;
}

const VERT_SRC = `#version 300 es
precision highp float;
in vec2 aPos;
in vec2 aUv;
uniform vec2 uCanvas;
uniform vec3 uMove;
out vec2 vUv;
void main() {
  vec2 p = (aPos / uCanvas) * 2.0 - 1.0;
  p.y = -p.y;
  p = p * uMove.z + uMove.xy;
  gl_Position = vec4(p, 0.0, 1.0);
  vUv = aUv;
}`;

const FRAG_SRC = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uTex;
uniform float uAlpha;
out vec4 fragColor;
void main() {
  vec4 c = texture(uTex, vUv);
  fragColor = vec4(c.rgb, c.a * uAlpha);
}`;

export function buildLatticeMesh(
  x: number,
  y: number,
  w: number,
  h: number,
  cell = 16
): { rest: Float32Array; uv: Float32Array; tri: Uint16Array } {
  const cols = Math.max(2, Math.ceil(w / cell));
  const rows = Math.max(2, Math.ceil(h / cell));
  const vCount = (cols + 1) * (rows + 1);
  const rest = new Float32Array(vCount * 2);
  const uv = new Float32Array(vCount * 2);
  let vi = 0;
  for (let r = 0; r <= rows; r++) {
    const ty = r / rows;
    for (let c = 0; c <= cols; c++) {
      const tx = c / cols;
      rest[2 * vi] = x + tx * w;
      rest[2 * vi + 1] = y + ty * h;
      uv[2 * vi] = tx;
      uv[2 * vi + 1] = ty;
      vi++;
    }
  }
  const tri = new Uint16Array(cols * rows * 6);
  let ti = 0;
  const stride = cols + 1;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const a = r * stride + c;
      const b = a + 1;
      const d = a + stride;
      const e = d + 1;
      tri[ti++] = a;
      tri[ti++] = b;
      tri[ti++] = d;
      tri[ti++] = b;
      tri[ti++] = e;
      tri[ti++] = d;
    }
  }
  return { rest, uv, tri };
}

/** Built-in default Mana 2.5D puppet definition (zero external downloads required). */
export function defaultManaPuppetDef(): ManaPuppetModelDef {
  return {
    version: 1,
    name: "Mana",
    canvas: [512, 640],
    anchors: {
      head: { cx: 256, cy: 265 },
      eyes: [
        [185, 228, 227, 266],
        [285, 228, 327, 266],
      ],
      face: [148, 152, 364, 376],
    },
    expressions: [
      { id: "shy", label: "Shy" },
      { id: "smile", label: "Smile" },
      { id: "surprised", label: "Surprised" },
      { id: "puffed", label: "Puffed" },
    ],
    layers: [
      { id: "back_hair", group: "hair", x: 100, y: 92, w: 312, h: 420, z: 0 },
      { id: "body", group: "body", x: 116, y: 356, w: 280, h: 270, z: 1 },
      { id: "face", group: "face", x: 140, y: 140, w: 232, h: 242, z: 2 },
      { id: "blush", group: "expr", x: 156, y: 268, w: 200, h: 68, z: 3, expression: "shy" },
      { id: "eyes", group: "eyes", x: 170, y: 218, w: 172, h: 56, z: 4 },
      { id: "mouth", group: "mouth", x: 222, y: 300, w: 68, h: 46, z: 5 },
      { id: "front_hair", group: "hair", x: 122, y: 88, w: 268, h: 220, z: 6 },
    ],
    rig: {
      lattice: 16,
      parts: [
        {
          kind: "cheek",
          id: "cheek_L",
          center: [192, 302],
          radius: [48, 44],
          core: 0.4,
          hz: 5,
          damp: 0.3,
          reach: 16,
          inward: 0.4,
          press: 0.45,
          squish: 0.5,
          cuts: [
            { axis: "y", from: 256, to: 276 },
            { axis: "x", from: 260, to: 228 },
          ],
        },
        {
          kind: "cheek",
          id: "cheek_R",
          center: [320, 302],
          radius: [48, 44],
          core: 0.4,
          hz: 5,
          damp: 0.3,
          reach: 16,
          inward: 0.4,
          press: 0.45,
          squish: 0.5,
          cuts: [
            { axis: "y", from: 256, to: 276 },
            { axis: "x", from: 252, to: 284 },
          ],
        },
      ],
    },
  };
}

function paintProceduralLayer(def: PuppetLayerDef): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = Math.max(2, Math.round(def.w));
  c.height = Math.max(2, Math.round(def.h));
  const ctx = c.getContext("2d");
  if (!ctx) return c;
  const w = c.width;
  const h = c.height;

  if (def.id === "back_hair") {
    const grad = ctx.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0, "#5c52a8");
    grad.addColorStop(1, "#2a2554");
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.ellipse(w * 0.5, h * 0.42, w * 0.46, h * 0.44, 0, 0, Math.PI * 2);
    ctx.fill();
  } else if (def.id === "body") {
    const grad = ctx.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0, "#3b3661");
    grad.addColorStop(1, "#1e1b33");
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.ellipse(w * 0.5, h * 0.62, w * 0.44, h * 0.52, 0, Math.PI, Math.PI * 2);
    ctx.lineTo(w * 0.94, h);
    ctx.lineTo(w * 0.06, h);
    ctx.closePath();
    ctx.fill();
    // collar accent
    ctx.fillStyle = "#f2f0ff";
    ctx.beginPath();
    ctx.moveTo(w * 0.36, h * 0.14);
    ctx.lineTo(w * 0.5, h * 0.34);
    ctx.lineTo(w * 0.64, h * 0.14);
    ctx.closePath();
    ctx.fill();
  } else if (def.id === "face") {
    const grad = ctx.createRadialGradient(w * 0.5, h * 0.45, w * 0.1, w * 0.5, h * 0.5, w * 0.5);
    grad.addColorStop(0, "#fff2eb");
    grad.addColorStop(1, "#f7dccd");
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.ellipse(w * 0.5, h * 0.5, w * 0.44, h * 0.46, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = "rgba(130, 88, 78, 0.35)";
    ctx.lineWidth = 3;
    ctx.stroke();
  } else if (def.id === "blush") {
    for (const cx of [w * 0.2, w * 0.8]) {
      const grad = ctx.createRadialGradient(cx, h * 0.5, 2, cx, h * 0.5, w * 0.18);
      grad.addColorStop(0, "rgba(255, 118, 152, 0.72)");
      grad.addColorStop(1, "rgba(255, 118, 152, 0)");
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.ellipse(cx, h * 0.5, w * 0.18, h * 0.38, 0, 0, Math.PI * 2);
      ctx.fill();
    }
  } else if (def.id === "eyes") {
    for (const cx of [w * 0.22, w * 0.78]) {
      ctx.fillStyle = "#ffffff";
      ctx.beginPath();
      ctx.ellipse(cx, h * 0.55, 22, 20, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = "#5b4cd6";
      ctx.beginPath();
      ctx.ellipse(cx, h * 0.56, 13, 15, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = "#1c1833";
      ctx.beginPath();
      ctx.arc(cx, h * 0.57, 6, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = "#ffffff";
      ctx.beginPath();
      ctx.arc(cx - 5, h * 0.48, 4.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = "#2b2340";
      ctx.lineWidth = 4;
      ctx.beginPath();
      ctx.arc(cx, h * 0.56, 22, Math.PI * 1.12, Math.PI * 1.88);
      ctx.stroke();
    }
  } else if (def.id === "mouth") {
    ctx.fillStyle = "#e87893";
    ctx.beginPath();
    ctx.ellipse(w * 0.5, h * 0.5, 14, 9, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = "#8a4254";
    ctx.lineWidth = 2.5;
    ctx.stroke();
  } else if (def.id === "front_hair") {
    const grad = ctx.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0, "#7568d1");
    grad.addColorStop(1, "#4d4396");
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.moveTo(w * 0.08, h * 0.65);
    ctx.quadraticCurveTo(w * 0.14, h * 0.05, w * 0.5, h * 0.04);
    ctx.quadraticCurveTo(w * 0.86, h * 0.05, w * 0.92, h * 0.65);
    ctx.quadraticCurveTo(w * 0.72, h * 0.34, w * 0.58, h * 0.56);
    ctx.quadraticCurveTo(w * 0.48, h * 0.32, w * 0.34, h * 0.58);
    ctx.quadraticCurveTo(w * 0.22, h * 0.35, w * 0.08, h * 0.65);
    ctx.closePath();
    ctx.fill();
  }
  return c;
}

export class ManaPuppet2DBackend implements ManaAvatarBackend {
  readonly format = "mana2d" as const;

  private canvas: HTMLCanvasElement | null = null;
  private gl: WebGL2RenderingContext | null = null;
  private prog: WebGLProgram | null = null;
  private uCanvas: WebGLUniformLocation | null = null;
  private uMove: WebGLUniformLocation | null = null;
  private uAlpha: WebGLUniformLocation | null = null;
  private aPos = 0;
  private aUv = 1;

  private model: ManaPuppetModelDef = defaultManaPuppetDef();
  private layers: LatticeLayer[] = [];
  private soft: SoftPartsRig | null = null;
  private reactions = new TouchReactionController();

  private params: AvatarParams = defaultAvatarParams();
  private userExpr: Record<string, number> = {};
  private shownExpr: Record<string, number> = {};
  private move = { x: 0, y: 0, s: 1 };
  private actionState: { id: AvatarActionId; t: number; strength: number } | null = null;
  private hairKick = { x: 0, vx: 0 };

  private rafId: number | null = null;
  private time = 0;
  private lastFrameMs = 0;
  private disposed = false;
  private rollCos = 1;
  private rollSin = 0;

  mount(container: HTMLElement): void {
    const canvas = document.createElement("canvas");
    canvas.style.width = "100%";
    canvas.style.height = "100%";
    canvas.style.display = "block";
    canvas.style.touchAction = "none";
    container.appendChild(canvas);
    this.canvas = canvas;

    const gl = canvas.getContext("webgl2", {
      alpha: true,
      premultipliedAlpha: false,
      antialias: true,
    });
    if (!gl) {
      throw new Error("WebGL2 is not available for ManaPuppet2DBackend");
    }
    this.gl = gl;
    this.initProgram(gl);
    this.startLoop();
  }

  private initProgram(gl: WebGL2RenderingContext): void {
    const compile = (type: number, src: string) => {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
        const log = gl.getShaderInfoLog(s);
        gl.deleteShader(s);
        throw new Error(`Shader compile error: ${log}`);
      }
      return s;
    };
    const vs = compile(gl.VERTEX_SHADER, VERT_SRC);
    const fs = compile(gl.FRAGMENT_SHADER, FRAG_SRC);
    const prog = gl.createProgram()!;
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      throw new Error(`Program link error: ${gl.getProgramInfoLog(prog)}`);
    }
    this.prog = prog;
    this.aPos = gl.getAttribLocation(prog, "aPos");
    this.aUv = gl.getAttribLocation(prog, "aUv");
    this.uCanvas = gl.getUniformLocation(prog, "uCanvas");
    this.uMove = gl.getUniformLocation(prog, "uMove");
    this.uAlpha = gl.getUniformLocation(prog, "uAlpha");
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
  }

  async load(source: string | ManaPuppetModelDef): Promise<void> {
    let def: ManaPuppetModelDef;
    let baseUrl = "";
    if (typeof source === "string") {
      const resp = await fetch(source);
      if (this.disposed) return;
      if (!resp.ok) throw new Error(`Failed to load puppet model: HTTP ${resp.status}`);
      def = (await resp.json()) as ManaPuppetModelDef;
      baseUrl = source.slice(0, source.lastIndexOf("/") + 1);
    } else {
      def = source;
    }

    if (this.disposed) return;
    this.clearLayers();
    this.model = def;
    const cell = def.rig?.lattice ?? 16;
    const sorted = [...def.layers].sort((a, b) => (a.z ?? 0) - (b.z ?? 0));

    const images = [];
    for (const layerDef of sorted) {
      const image = layerDef.src
        ? await this.loadImage(baseUrl + layerDef.src).catch(() => paintProceduralLayer(layerDef))
        : paintProceduralLayer(layerDef);
      if (this.disposed) return;
      images.push(image);
    }
    // Allocate GL resources only after asynchronous texture loading is complete.
    for (const [index, layerDef] of sorted.entries()) {
      const { rest, uv, tri } = buildLatticeMesh(
        layerDef.x,
        layerDef.y,
        layerDef.w,
        layerDef.h,
        cell
      );
      this.layers.push(this.createGlLayer(layerDef, rest, uv, tri, images[index]));
    }

    const eyes = def.anchors.eyes ?? [];
    const midX =
      eyes.length >= 2
        ? eyes.reduce((acc, e) => acc + (e[0] + e[2]) / 2, 0) / eyes.length
        : def.anchors.face
          ? (def.anchors.face[0] + def.anchors.face[2]) / 2
          : def.anchors.head.cx;

    const side = Math.max(def.canvas[0], def.canvas[1]);
    this.soft = def.rig?.parts?.length ? new SoftPartsRig(def.rig.parts, midX, side) : null;
    this.soft?.bindMeshCaps(
      this.layers.map((l) => ({ rest: l.rest, tri: l.tri, group: l.def.group }))
    );
    this.reactions.reset();
  }

  private loadImage(url: string): Promise<HTMLImageElement> {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.crossOrigin = "anonymous";
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error(`Failed to load texture: ${url}`));
      img.src = url;
    });
  }

  private createGlLayer(
    def: PuppetLayerDef,
    rest: Float32Array,
    uv: Float32Array,
    tri: Uint16Array,
    source: TexImageSource
  ): LatticeLayer {
    const out = new Float32Array(rest);
    const gl = this.gl;
    if (!gl) {
      return { def, rest, out, uv, tri, tex: null, posBuf: null, uvBuf: null, idxBuf: null, vao: null };
    }
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);

    const posBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
    gl.bufferData(gl.ARRAY_BUFFER, out, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(this.aPos);
    gl.vertexAttribPointer(this.aPos, 2, gl.FLOAT, false, 0, 0);

    const uvBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, uvBuf);
    gl.bufferData(gl.ARRAY_BUFFER, uv, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(this.aUv);
    gl.vertexAttribPointer(this.aUv, 2, gl.FLOAT, false, 0, 0);

    const idxBuf = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, idxBuf);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, tri, gl.STATIC_DRAW);

    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);

    gl.bindVertexArray(null);
    return { def, rest, out, uv, tri, tex, posBuf, uvBuf, idxBuf, vao };
  }

  private clearLayers(): void {
    const gl = this.gl;
    if (gl) {
      for (const l of this.layers) {
        if (l.tex) gl.deleteTexture(l.tex);
        if (l.posBuf) gl.deleteBuffer(l.posBuf);
        if (l.uvBuf) gl.deleteBuffer(l.uvBuf);
        if (l.idxBuf) gl.deleteBuffer(l.idxBuf);
        if (l.vao) gl.deleteVertexArray(l.vao);
      }
    }
    this.layers = [];
  }

  setParams(partial: Partial<AvatarParams>): void {
    Object.assign(this.params, partial);
    clampAvatarParams(this.params);
  }

  setExpression(id: string | null, weight = 1): void {
    this.userExpr = {};
    if (id) this.userExpr[id] = Math.min(1, Math.max(0, weight));
  }

  setTouchReaction(config: TouchReactionConfig | null): void {
    this.reactions.config = config;
  }

  onTouchReaction(cb: (event: TouchReactionEvent) => void): () => void {
    return this.reactions.subscribe(cb);
  }

  act(action: AvatarActionId, strength = 1): void {
    this.actionState = { id: action, t: 0, strength: Math.max(0.2, Math.min(1.5, strength)) };
  }

  canvasToModel(cssX: number, cssY: number): [number, number] {
    const cv = this.canvas;
    const [cw, ch] = this.model.canvas;
    if (!cv || cv.clientWidth <= 0 || cv.clientHeight <= 0) return [cssX, cssY];
    const ndcX = (2 * cssX) / cv.clientWidth - 1;
    const ndcY = 1 - (2 * cssY) / cv.clientHeight;
    const px = ((ndcX - this.move.x) / this.move.s + 1) * 0.5 * cw;
    const py = (1 - (ndcY - this.move.y) / this.move.s) * 0.5 * ch;
    return [px, py];
  }

  touch(phase: TouchPhase, x: number, y: number): boolean {
    const S = this.soft;
    if (!S) return false;
    if (phase === "down") {
      const face = this.layers.find((l) => l.def.id === "face" || l.def.group === "face");
      const rest = (face && restOn(face.rest, face.out, face.tri, x, y)) || [x, y];
      const cheek = S.pickCheek(rest[0], rest[1]);
      if (!cheek) return false;
      const prevTimes = { ...S.touchT };
      S.touchDown(
        cheek,
        [x, y],
        rest,
        this.time,
        this.layers.map((l) => ({ rest: l.rest, tri: l.tri, group: l.def.group }))
      );
      this.reactions.onDown(prevTimes, this.time, cheek.def.id);
      return true;
    }
    const held = S.held;
    if (!held) return false;
    if (phase === "move") {
      const dx = x - held.hold.at[0];
      const dy = y - held.hold.at[1];
      S.touchMove(dx * this.rollCos + dy * this.rollSin, -dx * this.rollSin + dy * this.rollCos, this.time);
    } else {
      S.touchUp(this.time, phase === "cancel");
    }
    return true;
  }

  poke(x: number, y: number, strength = 1): number {
    const head = this.model.anchors.head;
    if (Math.hypot(x - head.cx, y - head.cy) > 190) return 0;
    const dir = x < head.cx ? 1 : -1;
    this.hairKick.vx += dir * 160 * strength;
    return 1;
  }

  getPose(): PlaybackPose {
    return {
      params: { ...this.params },
      move: { ...this.move },
      expr: { ...this.shownExpr },
      activePart: this.soft?.held?.def.id ?? null,
      timestamp: this.time,
    };
  }

  renderPose(pose: PlaybackPose, dt = 1 / 30): void {
    this.params = clampAvatarParams({ ...pose.params });
    this.move = { ...pose.move };
    this.shownExpr = { ...pose.expr };
    this.stepDeformation(dt);
    this.draw();
  }

  private gaming = false;

  setGameMode(active: boolean) {
    this.gaming = active;
  }

  private startLoop(): void {
    this.lastFrameMs = performance.now();
    const tick = (nowMs: number) => {
      if (this.disposed) return;
      if (!frameDue(this.gaming, nowMs - this.lastFrameMs)) {
        this.rafId = requestAnimationFrame(tick);
        return;
      }
      const dt = Math.min(0.05, Math.max(0.001, (nowMs - this.lastFrameMs) / 1000));
      this.lastFrameMs = nowMs;
      this.time += dt;
      this.stepSimulation(dt);
      this.stepDeformation(dt);
      this.draw();
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  private stepSimulation(dt: number): void {
    // Idle breathing & subtle sway
    if (!this.gaming) this.params.breath = 0.5 + 0.5 * Math.sin(this.time * 1.8);
    if (this.actionState) {
      this.actionState.t += dt;
      const u = this.actionState.t;
      const env = Math.exp(-u * 4.5) * Math.sin(u * 12) * this.actionState.strength;
      if (this.actionState.id === "nod") this.params.angleY = -12 * env;
      else if (this.actionState.id === "shake") this.params.angleX = 14 * env;
      else if (this.actionState.id === "tilt") this.params.angleZ = 10 * env;
      else if (this.actionState.id === "hop") this.move.y = Math.max(0, 0.08 * env);
      if (u > 0.9) {
        this.actionState = null;
        this.move.y = 0;
      }
    }

    // Hair poke spring
    const hk = -90 * this.hairKick.x - 10 * this.hairKick.vx;
    this.hairKick.vx += hk * dt;
    this.hairKick.x += this.hairKick.vx * dt;

    // Soft cheeks + gesture reactions
    if (!this.gaming) this.soft?.step(dt, this.time, 1);
    const hasUserExpr = Object.values(this.userExpr).some((v) => v > 0.01);
    const reactFaces = this.reactions.step(
      dt,
      this.time,
      this.soft?.touchT ?? { down: -Infinity, up: -Infinity, cancel: false },
      !!this.soft?.held,
      hasUserExpr
    );

    const merged: Record<string, number> = { ...this.userExpr };
    for (const f of reactFaces) {
      merged[f.id] = Math.max(merged[f.id] ?? 0, f.shown);
    }
    this.shownExpr = merged;
  }

  private stepDeformation(_dt: number): void {
    const roll = (this.params.angleZ * Math.PI) / 180;
    this.rollCos = Math.cos(roll);
    this.rollSin = Math.sin(roll);
    const hc = this.model.anchors.head;
    const headShiftX = this.params.angleX * 0.7;
    const headShiftY = -this.params.angleY * 0.55 - this.params.breath * 2.5;
    const mouthScale = 0.65 + this.params.mouthOpen * 1.1;

    for (const L of this.layers) {
      const rest = L.rest;
      const out = L.out;
      const n = rest.length / 2;
      const isHead = L.def.group !== "body";
      for (let i = 0; i < n; i++) {
        let x = rest[2 * i];
        let y = rest[2 * i + 1];
        if (isHead) {
          const dx = x - hc.cx;
          const dy = y - hc.cy;
          x = hc.cx + dx * this.rollCos - dy * this.rollSin + headShiftX;
          y = hc.cy + dx * this.rollSin + dy * this.rollCos + headShiftY;
          if (L.def.group === "eyes") {
            x += this.params.eyeBallX * 4;
            y -= this.params.eyeBallY * 3 + (x < hc.cx ? this.params.browLY : this.params.browRY) * 4;
          } else if (L.def.group === "hair") {
            const lower = Math.max(0, (y - hc.cy) / 220);
            x += this.hairKick.x * lower;
          } else if (L.def.group === "mouth") {
            const mx = L.def.x + L.def.w * 0.5 + headShiftX;
            x += (x - mx) * (this.params.vowel * 0.18 + this.params.smile * 0.2);
            y -= this.params.smile * Math.abs(x - mx) * 0.18;
            const my = L.def.y + L.def.h * 0.5;
            y = my + (y - my) * mouthScale;
          }
        } else {
          x += this.params.bodyX + this.params.bodyZ * (this.model.canvas[1] - y) * 0.009;
          y -= this.params.breath * 3.0;
        }
        out[2 * i] = x;
        out[2 * i + 1] = y;
      }
      this.soft?.applyToMesh(rest, out, L.def.group, this.rollCos, this.rollSin);
    }
  }

  private draw(): void {
    const gl = this.gl;
    const cv = this.canvas;
    if (!gl || !cv || !this.prog) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.max(1, Math.round(cv.clientWidth * dpr));
    const h = Math.max(1, Math.round(cv.clientHeight * dpr));
    if (cv.width !== w || cv.height !== h) {
      cv.width = w;
      cv.height = h;
    }
    gl.viewport(0, 0, w, h);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.useProgram(this.prog);
    gl.uniform2f(this.uCanvas, this.model.canvas[0], this.model.canvas[1]);
    gl.uniform3f(this.uMove, this.move.x, this.move.y, this.move.s);

    for (const L of this.layers) {
      if (!L.vao || !L.posBuf || !L.tex) continue;
      let alpha = 1;
      if (L.def.expression) {
        alpha = this.shownExpr[L.def.expression] ?? 0;
        if (alpha <= 0.005) continue;
      }
      gl.bindBuffer(gl.ARRAY_BUFFER, L.posBuf);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, L.out);
      gl.bindTexture(gl.TEXTURE_2D, L.tex);
      gl.uniform1f(this.uAlpha, alpha);
      gl.bindVertexArray(L.vao);
      gl.drawElements(gl.TRIANGLES, L.tri.length, gl.UNSIGNED_SHORT, 0);
    }
    gl.bindVertexArray(null);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.rafId !== null) cancelAnimationFrame(this.rafId);
    this.clearLayers();
    if (this.gl && this.prog) {
      this.gl.deleteProgram(this.prog);
    }
    this.prog = null;
    this.gl = null;
    this.canvas?.remove();
    this.canvas = null;
  }
}
