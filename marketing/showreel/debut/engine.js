// Mana debut video: everything on screen is a function of window.seek(t).
// DOM layers (cards, sparkles, subtitles) are pure functions of t; every
// data-pop / data-fade is an absolute time, taken from the narration's word
// timestamps by build_debut.py. The Live2D model's hair/cloth physics are
// stateful, so render_debut.py seeks in order.
(async function () {
  "use strict";
  const data = await (await fetch("data.json")).json();
  const S = 2.4; // logical 800x450 stage -> 1920x1080 px

  // ---------- timing helpers ----------
  const clamp = (x, a = 0, b = 1) => Math.max(a, Math.min(b, x));
  const smooth = (x) => { x = clamp(x); return x * x * (3 - 2 * x); };
  const easeInOut = (x) => { x = clamp(x); return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2; };
  // closed-form damped-spring step response, 0 -> 1 (with a little overshoot)
  function spring(dt, freq = 3.0, zeta = 0.55) {
    if (dt <= 0) return 0;
    const w0 = 2 * Math.PI * freq, wd = w0 * Math.sqrt(1 - zeta * zeta), env = Math.exp(-zeta * w0 * dt);
    return 1 - env * (Math.cos(wd * dt) + (zeta * w0 / wd) * Math.sin(wd * dt));
  }

  const screenOf = Object.fromEntries(data.screens.map((s) => [s.key, s]));
  const last = data.screens[data.screens.length - 1].key;
  const layers = [...document.querySelectorAll(".layer")].map((el) => {
    const s = screenOf[el.dataset.key];
    return {
      el, key: el.dataset.key, start: s.start, end: s.end,
      pops: [...el.querySelectorAll("[data-pop]")].map((e) => ({ e, d: +e.dataset.pop })),
      fades: [...el.querySelectorAll("[data-fade]")].map((e) => ({ e, d: +e.dataset.fade })),
      tw: [...el.querySelectorAll("[data-tw]")].map((e) => ({ e, ph: +e.dataset.tw })),
    };
  });
  const $ = (id) => document.getElementById(id);
  const sub = $("sub");

  function drawDom(t) {
    for (const L of layers) {
      const fadeIn = L.start === 0 ? 1 : smooth((t - L.start + 0.1) / 0.2);
      const fadeOut = L.key === last ? 1 : 1 - smooth((t - L.end + 0.1) / 0.2);
      const vis = fadeIn * fadeOut;
      L.el.style.opacity = vis;
      if (vis <= 0) continue;
      for (const { e, d } of L.pops) {
        const p = spring(t - d);
        e.style.opacity = clamp(p * 1.6);
        e.style.scale = 0.82 + 0.18 * p;
      }
      for (const { e, d } of L.fades) e.style.opacity = smooth((t - d) / 0.3);
      for (const { e, ph } of L.tw) e.setAttribute("opacity", (0.14 + 0.3 * (0.5 + 0.5 * Math.sin(t * 2.4 + ph))).toFixed(3));
    }

    // reveal: the crystal charges, flashes, and the rays spread out behind her
    const r = t - screenOf.reveal.start;
    const charge = smooth(r / 0.8);
    $("revealCrystal").style.scale = 1 + 0.35 * charge + 0.04 * Math.sin(r * 40) * charge;
    $("revealCrystal").style.opacity = 1 - smooth((r - 0.78) / 0.08);
    $("flash").style.opacity = smooth((r - 0.62) / 0.16) * (1 - smooth((r - 0.85) / 0.6));
    $("rays").style.opacity = smooth((r - 0.8) / 0.5);
    $("rays").style.transformOrigin = "400px 215px";
    $("rays").style.rotate = `${r * 5}deg`;
    $("glow").style.opacity = 0.4 + 0.6 * charge;
    $("glow").style.scale = 0.7 + 0.5 * charge;
    $("glow").style.transformOrigin = "400px 215px";

    // code: the Approve button gets pressed on "yes"
    const press = spring(t - data.cues.yes, 2.5, 0.7);
    $("approve").style.boxShadow = `0 0 0 ${6 * press}px rgba(198,170,224,${0.35 * press})`;

    // talk: the "speaking" dot pulses while her reply streams in
    const speaking = t > data.cues.speakFrom && t < data.cues.speakTo;
    $("speakDot").style.opacity = speaking ? 0.45 + 0.55 * (0.5 + 0.5 * Math.sin(t * 14)) : 0.35;

    // subtitles
    const ln = data.lines.find((l) => t >= l.start - 0.05 && t <= l.end + 0.4);
    if (ln) {
      if (sub.textContent !== ln.text) sub.textContent = ln.text;
      // centred under the cards while she presents on the left, else mid-frame
      const scr = data.screens.find((s) => t >= s.start && t < s.end) || data.screens[data.screens.length - 1];
      sub.style.left = (SCREEN_SPOT[scr.key] ? 400 : 545) + "px";
      sub.style.opacity = smooth((t - ln.start + 0.05) / 0.12) * (1 - smooth((t - ln.end - 0.2) / 0.2));
    } else sub.style.opacity = 0;
  }

  // ---------- Mana (Live2D: DeepSeek-chan) ----------
  const app = new PIXI.Application({
    view: $("avatar"), width: 1920, height: 1080, backgroundAlpha: 0, antialias: true,
    preserveDrawingBuffer: true, autoStart: false, resolution: 1,
  });
  app.ticker.stop();
  const model = await PIXI.live2d.Live2DModel.from(
    "/windows-native-launcher/assets/avatar/model/deepseek-chan/" + encodeURIComponent("大肥鱼") + ".model3.json",
    { autoInteract: false, autoUpdate: false });
  app.stage.addChild(model);
  const im = model.internalModel;
  const core = im.coreModel;
  im.motionManager.groups.idle = undefined; // no auto-replayed idle motion: every pose is ours
  im.motionManager.stopAllMotions();
  im.eyeBlink = undefined; // blinks are scheduled below, deterministically
  model.elapsedTime = 0;

  // This is a VTube Studio model: AngleX/Y/Z and PositionX/Z are its tracking inputs (head and
  // body), keyN switch its expressions (key1 dark face, key2 tears, key4 heart eyes, key5 ><,
  // key6 smug eyes, key7 blush). Every param here is written every frame, so nothing sticks.
  const NEUTRAL = { ParamEyeLOpen: 1, ParamEyeROpen: 1 };
  const SMILE = { MouthSmile_L: 0.8, MouthSmile_R: 0.8 };
  const POSE = {
    idle: { ...SMILE, MouthSmile_L: 0.4, MouthSmile_R: 0.4 },
    closed: { ParamEyeLOpen: 0, ParamEyeROpen: 0, AngleY: -8 },
    greeting: { ...SMILE, AngleZ: -9, PositionZ: -4 },
    smile: { ...SMILE, EyeSmile: 1, AngleZ: -6 },
    heart: { ...SMILE, key4: 1, AngleZ: -8, PositionZ: -3 },
    bow: { ...SMILE, AngleY: -24, ParamEyeLOpen: 0, ParamEyeROpen: 0 },
    listening: { ...SMILE, AngleZ: 10, AngleX: 10, ParamEyeBallX: 0.4 },
    smug: { ...SMILE, key6: 1, AngleZ: 8, AngleX: -8 },
    tears: { key2: 1, AngleY: -10, AngleZ: 7 },
    dark: { key1: 1, AngleY: -6 },
    soft: { ...SMILE, EyeSmile: 1, AngleZ: -6, AngleY: -4 },
    blush: { ...SMILE, key7: 1, EyeSmile: 1, AngleZ: -8 },
    otsu: { ...SMILE, key5: 1, key7: 1, AngleZ: -12, PositionZ: -5 },
  };
  const events = data.events;
  const PARAMS = [...new Set(Object.values(POSE).flatMap(Object.keys).concat(Object.keys(NEUTRAL)))];
  const EYE_SHUT = new Set(["closed", "bow"]);

  function poseValue(id, t) {
    let v = NEUTRAL[id] ?? 0;
    for (const e of events) {
      if (e.t > t) break;
      const target = POSE[e.pose][id] ?? NEUTRAL[id] ?? 0;
      v += (target - v) * smooth((t - e.t) / 0.35);
    }
    return v;
  }
  const poseAt = (t) => { let p = "idle"; for (const e of events) { if (e.t > t) break; p = e.pose; } return p; };

  // blinks every ~3-4.5s (fixed pseudo-random sequence), 0.16s each
  const blinks = [];
  for (let t = 1.9, k = 7; t < data.duration; ) { blinks.push(t); k = (k * 1103515245 + 12345) % 2147483648; t += 3 + (k % 1500) / 1000; }
  const blinkAt = (t) => blinks.reduce((m, b) => Math.max(m, 1 - Math.abs(t - b) / 0.08), 0);

  // slow side-to-side sway, ~4.2s per cycle: slower than her breathing so the two don't lock together
  const sway = (t) => Math.sin((2 * Math.PI * t) / 4.2);

  let curT = 0;
  im.on("afterMotionUpdate", () => {
    const t = curT;
    const m = data.mouth[Math.min(data.mouth.length - 1, Math.round(t * data.fps))] || 0;
    const v = Object.fromEntries(PARAMS.map((id) => [id, poseValue(id, t)]));
    const blink = EYE_SHUT.has(poseAt(t)) || v.key5 > 0.5 ? 1 : 1 - blinkAt(t);
    v.ParamEyeLOpen *= blink;
    v.ParamEyeROpen *= blink;
    v.ParamMouthOpenY = m * 0.95;
    v.AngleX = (v.AngleX || 0) + 4 * Math.sin(t * 0.6);
    v.AngleY = (v.AngleY || 0) + 4 * m;                                  // small nods on stressed syllables
    v.AngleZ = (v.AngleZ || 0) + 2.5 * Math.sin(t * 0.43 + 1) + 3 * sway(t - 0.25); // head trails the body
    v.PositionZ = (v.PositionZ || 0) + 4 * sway(t);
    v.PositionX = (v.PositionX || 0) + 3 * Math.sin(t * 0.31 + 2);
    v.ParamBreath = 0.5 + 0.5 * Math.sin((2 * Math.PI * t) / 3.2);
    for (const [id, val] of Object.entries(v)) core.setParameterValueById(id, val);
  });

  // where she stands, in logical stage units: horizontal centre, top of the frame on her body
  // (fraction of her height), and how much of her height fills the 450-unit stage
  const SPOT = {
    full: { cx: 400, top: -0.02, span: 1.06, a: 1 },
    presenter: { cx: 165, top: -0.01, span: 0.5, a: 1 },
    closeup: { cx: 400, top: 0.02, span: 0.3, a: 1 },
  };
  const SCREEN_SPOT = { reveal: "full", tease: "closeup" };
  const spotOf = (key) => SPOT[SCREEN_SPOT[key] || "presenter"];

  // art bounds from the model's own mesh, so framing doesn't depend on its canvas padding
  model.update(16); app.renderer.render(app.stage);
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i < core.getDrawableCount(); i++) {
    if (core.getDrawableOpacity(i) <= 0) continue;
    const vs = im.getDrawableVertices(i);
    for (let j = 0; j < vs.length; j += 2) {
      x0 = Math.min(x0, vs[j]); x1 = Math.max(x1, vs[j]); y0 = Math.min(y0, vs[j + 1]); y1 = Math.max(y1, vs[j + 1]);
    }
  }
  // her head sits a little left of the mesh's centre (the tail sweeps out to the right)
  const HEAD_X = x0 + (x1 - x0) * 0.47;

  function placeModel(t) {
    let p = { ...spotOf(data.screens[0].key) };
    for (const s of data.screens) {
      if (s.start > t) break;
      const q = spotOf(s.key), k = easeInOut((t - s.start) / 0.6);
      for (const f of ["cx", "top", "span", "a"]) p[f] += (q[f] - p[f]) * k;
    }
    const r = t - screenOf.reveal.start; // she materialises out of the flash
    let grow = 1;
    if (r < 1.4) { const k = smooth((r - 0.72) / 0.45); p.a *= k; grow = 0.9 + 0.1 * k; }
    const scale = (450 * S) / ((y1 - y0) * p.span) * grow;
    model.scale.set(scale);
    model.x = (p.cx + 2.5 * sway(t)) * S - HEAD_X * scale; // a few px of drift with the lean
    model.y = -(y0 + (y1 - y0) * p.top) * scale;
    model.alpha = p.a;
  }

  let lastT = 0;
  window.seek = (t) => {
    curT = t;
    drawDom(t);
    placeModel(t);
    model.update(Math.max(0.001, (t - lastT) * 1000)); // deltaTime must be > 0 or the model skips its update
    lastT = Math.max(lastT, t);
    app.renderer.render(app.stage);
    return true;
  };

  await document.fonts.ready;
  await Promise.all([...document.images].map((img) => img.decode().catch(() => {})));
  window.seek(0);
  window.debutReady = true;
})().catch((e) => { window.debutError = String(e && e.stack || e); console.error(e); });
