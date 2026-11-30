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
  const easeOut = (x) => 1 - Math.pow(1 - clamp(x), 3);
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
      slides: [...el.querySelectorAll("[data-slide]")].map((e) => ({ e, d: +e.dataset.slide })),
      dims: [...el.querySelectorAll("[data-dim]")].map((e) => ({ e, d: +e.dataset.dim, lo: +(e.dataset.min || 0.4) })),
      offs: [...el.querySelectorAll("[data-off]")].map((e) => ({ e, d: +e.dataset.off })),
      spins: [...el.querySelectorAll("[data-spin]")],
      types: [...el.querySelectorAll("[data-type]")].map((e) => ({ e, a: +e.dataset.type, b: +e.dataset.until, s: e.dataset.text })),
      carets: [...el.querySelectorAll("[data-caret]")].map((e) => ({ e, d: +e.dataset.caret })),
      waves: [...el.querySelectorAll("[data-wave]")].map((e) => ({ e, i: +e.dataset.wave })),
      sweeps: [...el.querySelectorAll("[data-sweep]")].map((e) => ({ e, d: +e.dataset.sweep })),
      bars: [...el.querySelectorAll("[data-bar]")].map((e) => ({ e, d: +e.dataset.bar, a: +e.dataset.from, b: +e.dataset.to })),
      dashes: [...el.querySelectorAll("[data-dash]")].map((e) => ({ e, d: +e.dataset.dash })),
    };
  });
  const $ = (id) => document.getElementById(id);
  const bokehs = [...document.querySelectorAll("[data-bk]")];
  const revealParts = [...document.querySelectorAll("[data-pt]")], revealStars = [...document.querySelectorAll("[data-bs]")];
  const sub = $("sub");

  function drawDom(t) {
    for (const L of layers) {
      const fadeIn = L.start === 0 ? 1 : smooth((t - L.start + 0.1) / 0.2);
      const fadeOut = L.key === last ? 1 : 1 - smooth((t - L.end + 0.1) / 0.2);
      const vis = fadeIn * fadeOut;
      L.el.style.opacity = vis;
      L.el.style.translate = `${-14 * (1 - fadeOut)}px 0`; // outgoing screen drifts left as it fades
      if (vis <= 0) continue;
      for (const { e, d } of L.slides) {
        const p = spring(t - d, 2.2, 0.75);
        e.style.opacity = clamp(p * 1.4);
        e.style.translate = `${28 * (1 - p)}px 0`;
        e.style.filter = p < 0.98 ? `blur(${(6 * clamp(1 - p)).toFixed(2)}px)` : "none";
      }
      for (const { e, d, lo } of L.dims) e.style.opacity = lo + (1 - lo) * smooth((t - d) / 0.25);
      for (const { e, d } of L.offs) e.style.opacity = 1 - smooth((t - d) / 0.15);
      for (const e of L.spins) e.style.rotate = `${(t * 400) % 360}deg`;
      for (const { e, a, b, s } of L.types) { const n = Math.round(s.length * clamp((t - a) / (b - a))); if (e.textContent.length !== n) e.textContent = s.slice(0, n); }
      for (const { e, d } of L.carets) e.style.opacity = t < d ? (Math.floor(t * 2.2) % 2 ? 0.2 : 1) : 1 - smooth((t - d) / 0.2);
      // scan line: sweeps down its parent once, over 0.9s
      for (const { e, d } of L.sweeps) { const k = (t - d) / 0.9; e.style.top = `${(100 * clamp(k)).toFixed(2)}%`; e.style.opacity = k > 0 && k < 1 ? Math.sin(Math.PI * k) : 0; }
      for (const { e, d, a, b } of L.bars) e.style.width = `${(a + (b - a) * easeInOut((t - d) / 0.9)).toFixed(2)}%`;
      // a light pulse runs along the path once (pathLength=1, dasharray "len gap")
      for (const { e, d } of L.dashes) e.style.strokeDashoffset = (0.3 - 1.4 * clamp((t - d) / 0.5)).toFixed(3);
      for (const { e, i } of L.waves) {
        const m = data.mouth[Math.max(0, Math.round((t - i * 0.012) * data.fps))] || 0;
        e.style.scale = `1 ${(0.12 + 0.88 * m * (0.55 + 0.45 * Math.abs(Math.sin(i * 2.3 + t * 7)))).toFixed(3)}`;
      }
      for (const { e, d } of L.pops) {
        const p = spring(t - d);
        e.style.opacity = clamp(p * 1.6);
        e.style.scale = 0.82 + 0.18 * p;
      }
      for (const { e, d } of L.fades) e.style.opacity = smooth((t - d) / 0.3);
      for (const { e, ph } of L.tw) e.setAttribute("opacity", (0.14 + 0.3 * (0.5 + 0.5 * Math.sin(t * 2.4 + ph))).toFixed(3));
    }

    // reveal: on the music intro the crystal drifts down while light streams into it, pulsing on
    // each beat; at data.reveal.burst it bursts (flash, two light rings, sparkles flung out) and she
    // materialises as a glowing white silhouette that fills in with colour (see placeModel/ghost).
    {
      const B = data.reveal.burst, beat = data.reveal.beat;
      let pulse = 0;
      for (let k = 0; k * beat < B; k++) if (t >= k * beat) pulse = Math.max(pulse, Math.exp(-(t - k * beat) * 7));
      const pre = t < B;
      const cr = $("revealCrystal");
      const jitter = 0.05 * Math.sin(t * 60) * smooth((t - (B - 0.35)) / 0.35);
      cr.style.translate = `0 ${(-260 * (1 - easeOut(t / 1.2))).toFixed(1)}px`;
      cr.style.scale = (0.8 + 0.3 * smooth(t / B) + 0.14 * pulse + jitter).toFixed(3);
      cr.style.opacity = 1 - smooth((t - B) / 0.06);
      const bloom = $("bloom");
      bloom.style.opacity = pre ? 0.3 + 0.5 * smooth(t / B) + 0.3 * pulse : 0.4 + 0.6 * (1 - smooth((t - B) / 1.3));
      bloom.style.scale = pre ? 0.55 + 0.3 * smooth(t / B) + 0.05 * pulse : 0.85 + 0.65 * easeOut((t - B) / 0.9);
      $("flash").style.opacity = smooth((t - B + 0.05) / 0.05) * (1 - smooth((t - B) / 0.5));
      for (const [i, id] of ["ring1", "ring2"].entries()) {
        const dt = t - B - 0.1 * i, ring = $(id);
        ring.style.opacity = dt > 0 ? (0.95 * (1 - smooth(dt / (0.9 + 0.2 * i)))).toFixed(3) : 0;
        ring.style.scale = dt > 0 ? (0.2 + (3.4 + i) * easeOut(dt / (0.9 + 0.2 * i))).toFixed(3) : 0.2;
      }
      const sh = $("shafts");
      sh.style.opacity = (smooth((t - B) / 0.35) * (0.85 - 0.45 * smooth((t - B - 1.2) / 2))).toFixed(3);
      sh.style.rotate = `${(t * 5).toFixed(2)}deg`;
      for (const e of revealParts) {
        const [a, r, t0, d] = e.dataset.pt.split(",").map(Number);
        const p = (t - t0) / d;
        if (p <= 0 || p >= 1) { e.style.opacity = 0; continue; }
        const rr = r * (1 - p * p), ang = a + 1.6 * p;
        e.style.translate = `${(400 + rr * Math.cos(ang)).toFixed(1)}px ${(218 + 0.8 * rr * Math.sin(ang)).toFixed(1)}px`;
        e.style.opacity = (smooth(p / 0.2) * (1 - smooth((p - 0.85) / 0.15))).toFixed(3);
      }
      for (const e of revealStars) {
        const [a, v, s] = e.dataset.bs.split(",").map(Number);
        const dt = t - B;
        if (dt <= 0) { e.style.opacity = 0; continue; }
        const dist = v * (1 - Math.exp(-3.2 * dt));
        e.style.translate = `${(400 + dist * Math.cos(a)).toFixed(1)}px ${(218 + 0.85 * dist * Math.sin(a) + 14 * dt).toFixed(1)}px`;
        e.style.opacity = (smooth(dt / 0.05) * (1 - smooth((dt - 0.5) / 1.5))).toFixed(3);
        e.style.rotate = `${(dt * 120 * s).toFixed(1)}deg`;
      }
    }

    // code: the Approve button gets pressed on "yes"
    const press = spring(t - data.cues.yes, 2.5, 0.7);
    $("approve").style.boxShadow = `0 0 0 ${6 * press}px rgba(198,170,224,${0.35 * press * (1 - smooth((t - data.cues.yes - 0.6) / 0.5))})`;
    $("approve").style.scale = t > data.cues.yes ? 1 - 0.06 * Math.sin(Math.PI * clamp((t - data.cues.yes) / 0.25)) : 1;
    for (const [i, b] of bokehs.entries()) b.style.translate = `${(30 * Math.sin(t * 0.07 * (1 + i % 3) + i)).toFixed(1)}px ${(20 * Math.cos(t * 0.05 * (1 + i % 4) + 2 * i)).toFixed(1)}px`;

    // talk: the "speaking" dot pulses while her reply streams in
    const speaking = t > data.cues.speakFrom && t < data.cues.speakTo;
    $("speakDot").style.opacity = speaking ? 0.45 + 0.55 * (0.5 + 0.5 * Math.sin(t * 14)) : 0.35;

    // subtitles
    const ln = data.lines.find((l) => t >= l.start - 0.05 && t <= l.end + 0.4);
    if (ln) {
      if (sub.dataset.line !== String(ln.start)) {
        sub.dataset.line = String(ln.start);
        sub.innerHTML = ln.words.map(([w]) => `<span>${w}</span>`).join(" ");
      }
      [...sub.children].forEach((e, i) => { e.style.opacity = (0.42 + 0.58 * smooth((t - ln.words[i][1] + 0.05) / 0.15)).toFixed(3); });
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
  // body). ParamMouthForm is what actually curves her mouth (+1 smile, -1 small "o"); eyes shut
  // with EyeSmile give happy ^^ eyes. keyN switch expressions: key1 gloom shading, key4 heart
  // eyes, key5 ><, key6 half-lidded smug eyes, key7 blush, key13 sweat. TongueOut + one eye shut
  // is her "tehe". _mouth is a floor for the lip-sync (so the tongue shows). Every param is
  // written every frame, so nothing sticks.
  const NEUTRAL = { ParamEyeLOpen: 1, ParamEyeROpen: 1 };
  const EYES = (o, smile = 0) => ({ ParamEyeLOpen: o, ParamEyeROpen: o, EyeSmile: smile });
  const POSE = {
    closed:    { ...EYES(0), ParamMouthForm: 0.3, AngleY: -8 },
    curious:   { ...EYES(1.08), BrowInnerUp: 1, ParamMouthForm: -0.2, AngleZ: 9, AngleX: -4 },
    delighted: { key4: 1, ParamMouthForm: 1, AngleZ: -8, AngleY: 4 },
    beam:      { ...EYES(0, 1), ParamMouthForm: 1, AngleZ: -7 },
    cheerful:  { ParamMouthForm: 1, AngleZ: -6 },
    warm:      { ...EYES(0.72, 1), ParamMouthForm: 0.8, AngleZ: -6, AngleY: -3 },
    bow:       { ...EYES(0, 1), ParamMouthForm: 1, AngleY: -22 },
    proud:     { ...EYES(0.75, 1), ParamMouthForm: 1, AngleY: 6, AngleZ: 4 },
    thinking:  { ParamMouthForm: -0.1, ParamEyeBallX: -0.5, ParamEyeBallY: 0.7, AngleZ: 9, AngleX: -6, AngleY: 4 },
    looking:   { ParamMouthForm: 0.6, ParamEyeBallX: 0.8, AngleX: 12, AngleZ: 4 },
    eager:     { ...EYES(1.1), BrowInnerUp: 0.6, ParamMouthForm: 1, AngleZ: -9, AngleY: 3 },
    gentle:    { ...EYES(0.8, 1), ParamMouthForm: 0.7, AngleZ: 10 },
    excited:   { ...EYES(1.1), ParamMouthForm: 1, AngleZ: -10, AngleY: 4 },
    calm:      { ...EYES(0, 1), ParamMouthForm: 0.4, AngleY: -4, AngleZ: 6 },
    worried:   { ...EYES(1.05), key13: 1, BrowInnerUp: 1, ParamMouthForm: -0.6, AngleZ: 7 },
    cheeky:    { ...EYES(0.62, 1), ParamMouthForm: 1, AngleZ: 10, AngleX: -7 },
    teasing:   { ParamEyeLOpen: 0.5, ParamEyeROpen: 0.75, EyeSmile: 1, key7: 0.5, ParamMouthForm: 1, AngleZ: 13, AngleX: -10 },
    tehe:      { ParamEyeLOpen: 0, ParamEyeROpen: 1, EyeSmile: 1, TongueOut: 1, _mouth: 0.38, ParamMouthForm: 1, AngleZ: -12 },
    blush:     { ...EYES(0, 1), key7: 1, ParamMouthForm: 1, AngleZ: -8 },
    heart:     { key4: 1, ParamMouthForm: 1, AngleZ: -8 },
    otsu:      { key5: 1, key7: 1, ParamMouthForm: 1, AngleZ: -12 },
  };
  const events = data.events;
  const PARAMS = [...new Set(Object.values(POSE).flatMap(Object.keys).concat(Object.keys(NEUTRAL)))];

  function poseValue(id, t) {
    let v = NEUTRAL[id] ?? 0;
    for (const e of events) {
      if (e.t > t) break;
      const target = POSE[e.pose][id] ?? NEUTRAL[id] ?? 0;
      v += (target - v) * smooth((t - e.t) / 0.3);
    }
    return v;
  }

  // blinks every ~3-4.5s (fixed pseudo-random sequence), 0.16s each
  const blinks = [];
  for (let t = 1.9, k = 7; t < data.duration; ) { blinks.push(t); k = (k * 1103515245 + 12345) % 2147483648; t += 3 + (k % 1500) / 1000; }
  const blinkAt = (t) => blinks.reduce((m, b) => Math.max(m, 1 - Math.abs(t - b) / 0.08), 0);

  // slow side-to-side sway, ~4.2s per cycle: slower than her breathing so the two don't lock together
  const sway = (t) => Math.sin((2 * Math.PI * t) / 4.2);
  const bump = (x) => (x > 0 && x < 1 ? Math.sin(Math.PI * x) : 0);
  const nodAt = (t) => data.nods.reduce((m, n) => m + bump((t - n) / 0.5), 0);
  const hopAt = (t) => data.hops.reduce((m, h) => m + bump((t - h) / 0.38), 0);

  // gestures: the model's own arm animations (motion3 curves), sampled at t. "in" plays from a
  // gesture's start and holds its last frame; "out" plays from its end back to the default arms.
  const MOVES = { finger: ["竖手指切出来动画", "竖手指切回默认"], chest: ["默认手切举手", "举手切默认手"] };
  const base = "/windows-native-launcher/assets/avatar/model/deepseek-chan/Animation/";
  async function loadMotion(name) {
    const j = await (await fetch(base + encodeURIComponent(name) + ".motion3.json")).json();
    return { dur: j.Meta.Duration, curves: j.Curves.filter((c) => c.Target === "Parameter").map((c) => ({ id: c.Id, seg: c.Segments })) };
  }
  const B = (p0, p1, p2, p3, s) => { const u = 1 - s; return u * u * u * p0 + 3 * u * u * s * p1 + 3 * u * s * s * p2 + s * s * s * p3; };
  function curveAt(seg, t) {
    let x0 = seg[0], y0 = seg[1], i = 2;
    while (i < seg.length) {
      const type = seg[i];
      if (type === 1) {
        const [ax, ay, bx, by, x3, y3] = seg.slice(i + 1, i + 7);
        if (t <= x3) { // solve x(s) = t by bisection, then return y(s)
          let lo = 0, hi = 1;
          for (let k = 0; k < 24; k++) { const mid = (lo + hi) / 2; if (B(x0, ax, bx, x3, mid) < t) lo = mid; else hi = mid; }
          return B(y0, ay, by, y3, (lo + hi) / 2);
        }
        x0 = x3; y0 = y3; i += 7;
      } else {
        const x1 = seg[i + 1], y1 = seg[i + 2];
        if (t <= x1) return type === 0 ? y0 + (y1 - y0) * clamp((t - x0) / (x1 - x0 || 1)) : type === 2 ? y0 : y1;
        x0 = x1; y0 = y1; i += 3;
      }
    }
    return y0;
  }
  const motions = {};
  for (const [k, [a, b]] of Object.entries(MOVES)) motions[k] = { in: await loadMotion(a), out: await loadMotion(b) };
  const gestures = data.gestures.map((g) => ({ ...g, end: Math.max(g.end, g.start + motions[g.move].in.dur) }));
  const GESTURE_IDS = [...new Set(Object.values(motions).flatMap((m) => [...m.in.curves, ...m.out.curves].map((c) => c.id)))];
  const GESTURE_REST = Object.fromEntries(GESTURE_IDS.map((id) => [id, core.getParameterDefaultValue(core.getParameterIndex(id))]));

  function gestureValues(t) {
    const v = { ...GESTURE_REST };
    for (const g of gestures) {
      if (t < g.start) break;
      const m = motions[g.move], out = t >= g.end;
      const mo = out ? m.out : m.in;
      const dt = Math.min(out ? t - g.end : t - g.start, mo.dur);
      for (const c of mo.curves) v[c.id] = curveAt(c.seg, dt);
    }
    return v;
  }

  let curT = 0;
  im.on("afterMotionUpdate", () => {
    const t = curT;
    const m = data.mouth[Math.min(data.mouth.length - 1, Math.round(t * data.fps))] || 0;
    const v = Object.fromEntries(PARAMS.map((id) => [id, poseValue(id, t)]));
    const shut = Math.min(v.ParamEyeLOpen, v.ParamEyeROpen) < 0.5 || v.key5 > 0.5;
    const blink = shut ? 1 : 1 - blinkAt(t);
    v.ParamEyeLOpen *= blink;
    v.ParamEyeROpen *= blink;
    v.ParamMouthOpenY = Math.max(m * 0.95, v._mouth);
    delete v._mouth;
    v.AngleX = (v.AngleX || 0) + 4 * Math.sin(t * 0.6);
    v.AngleY = (v.AngleY || 0) + 4 * m - 9 * nodAt(t);                     // small nods on stressed syllables + on cue words
    v.AngleZ = (v.AngleZ || 0) + 2.5 * Math.sin(t * 0.43 + 1) + 3 * sway(t - 0.25); // head trails the body
    v.PositionZ = (v.PositionZ || 0) + 4 * sway(t);
    v.PositionX = (v.PositionX || 0) + 3 * Math.sin(t * 0.31 + 2);
    v.ParamBreath = 0.5 + 0.5 * Math.sin((2 * Math.PI * t) / 3.2);
    Object.assign(v, gestureValues(t));
    for (const [id, val] of Object.entries(v)) core.setParameterValueById(id, val);
  });

  // where she stands, in logical stage units: horizontal centre, top of the frame on her body
  // (fraction of her height), and how much of her height fills the 450-unit stage
  const SPOT = {
    full: { cx: 400, top: -0.02, span: 1.06, a: 1 },
    presenter: { cx: 165, top: -0.01, span: 0.5, a: 1 },
    closeup: { cx: 400, top: 0.02, span: 0.36, a: 1 },
    waist: { cx: 400, top: -0.015, span: 0.6, a: 1 },
  };
  const SCREEN_SPOT = { reveal: "full", tease: "closeup" };
  const lerpSpot = (a, b, k) => Object.fromEntries(Object.keys(a).map((f) => [f, a[f] + (b[f] - a[f]) * k]));
  const spotOf = (key, t) => key === "reveal"
    ? lerpSpot(SPOT.full, SPOT.waist, easeInOut((t - data.reveal.burst - 0.6) / 3.2))
    : SPOT[SCREEN_SPOT[key] || "presenter"];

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

  const glow = $("herGlow");
  function placeModel(t) {
    let p = { ...spotOf(data.screens[0].key, t) };
    for (const s of data.screens) {
      if (s.start > t) break;
      const q = spotOf(s.key, t), k = easeInOut((t - s.start) / 0.6);
      for (const f of ["cx", "top", "span", "a"]) p[f] += (q[f] - p[f]) * k;
    }
    const r = t - data.reveal.burst; // she materialises out of the burst
    p.a *= smooth(r / 0.1);
    const grow = 0.93 + 0.07 * easeOut(r / 0.7);
    const scale = (450 * S) / ((y1 - y0) * p.span) * grow;
    model.scale.set(scale);
    model.x = (p.cx + 2.5 * sway(t)) * S - HEAD_X * scale; // a few px of drift with the lean
    model.y = -(y0 + (y1 - y0) * p.top) * scale - 9 * S * hopAt(t);
    glow.style.translate = `${p.cx - 280}px -50px`;
    glow.style.opacity = p.a;
    model.alpha = p.a;
  }

  const ghost = $("ghost"), gctx = ghost.getContext("2d");
  let lastT = 0;
  window.seek = (t) => {
    curT = t;
    drawDom(t);
    placeModel(t);
    model.update(Math.max(0.001, (t - lastT) * 1000)); // deltaTime must be > 0 or the model skips its update
    lastT = Math.max(lastT, t);
    app.renderer.render(app.stage);
    const r = t - data.reveal.burst;
    const white = r < 0 ? 0 : 1 - smooth((r - 0.25) / 0.75);
    ghost.style.opacity = white.toFixed(3);
    if (white > 0) { gctx.clearRect(0, 0, 1920, 1080); gctx.drawImage(app.view, 0, 0); }
    return true;
  };

  await document.fonts.ready;
  await Promise.all([...document.images].map((img) => img.decode().catch(() => {})));
  window.seek(0);
  window.debutReady = true;
})().catch((e) => { window.debutError = String(e && e.stack || e); console.error(e); });
