"""Builds the debut video page: debut/index.html (every screen's layer, laid out
on an 800x450 logical stage scaled to 1920x1080) and debut/data.json (screen
times, pose events, subtitles and a per-frame mouth curve).

Everything is timed to the one narration take: whisper's word timestamps
(timeline.json "words") put each screen on its cue phrase and each pop-in on
the word it illustrates. A new take only needs a fresh whisper pass (16kHz wav):
  whisper-cli -m ggml-large-v3-turbo-q5_0.bin -f take.wav -l en -ml 1 -sow -ojf -of audio/narration/v2-words
  whisper-cli -m ggml-large-v3-turbo-q5_0.bin -f take.wav -l en -ojf -of audio/narration/v2-segments
debut/engine.js animates it all from a single seek(t); render_debut.py drives
that frame by frame.
Run: python build_debut.py
"""

import itertools
import json
import math
import pathlib

import librosa
import numpy as np


HERE = pathlib.Path(__file__).parent
OUT = HERE / "debut"
FPS = 60

# Mana's own palette (marketing/concept/DESIGN_NOTES.md): headphone navy for the ground, her
# lavender hair as the accent, its glowing sky-blue ends for glows and light, a lavender-white
# like her hoodie for text.
ACCENT, SKY, INK, MUTED = "#c6aae0", "#a3d2fa", "#f3ecfa", "#a9a6cf"
PANEL, BORDER, GROUND = "#161b40", "#2d3570", "#0d1131"
MANA_BUBBLE, USER_BUBBLE, ERR = "#1c2250", "#3d3a82", "#e0707a"
ACCENT_RGB, SKY_RGB = "198,170,224", "163,210,250"
SHAPE = (f"background: linear-gradient(165deg, rgba(38,45,104,0.94), rgba(19,23,60,0.94)); border: 1px solid rgba({ACCENT_RGB},0.24); "
         f"box-sizing: border-box; box-shadow: inset 0 1px 0 rgba(255,255,255,0.08), 0 14px 40px rgba(0,0,0,0.5), 0 0 60px rgba({SKY_RGB},0.10)")
MONO = "font-family: 'Geist Mono', ui-monospace, monospace"
DISPLAY = "font-family: Fraunces, Georgia, serif"
CARD = "left: 320px; right: 30px; top: 50%; transform: translateY(-54%)"  # right-hand card stage; Mana presents on the left


def at(css, inner="", pop=None, fade=None, id=None):
    """Absolutely placed element. pop/fade = absolute video time (s) it springs/fades in."""
    attrs = (f' data-pop="{pop}"' if pop is not None else "") + (f' data-fade="{fade}"' if fade is not None else "") \
        + (f' id="{id}"' if id else "")
    return f'<div{attrs} style="position: absolute; {css}">{inner}</div>'


_crystal_ids = itertools.count()


def crystal(h=30):
    """Mana's crystal, from her hair-tie design (marketing/concept/DESIGN_NOTES.md): a slender
    needle-pointed shard, cut as a faceted gem: eight facets lit from the upper left (pale on the
    lit side, periwinkle deepening to indigo in the shade), a bright crown face, a soft inner glow,
    a thread of rainbow fire, a white rim, a star glint and a blue halo. Same box and centre as
    before; the halo and glint overflow it. Each copy gets its own gradient/filter ids."""
    n = next(_crystal_ids)
    T, L, R, B = (0, -18), (-4.6, 1), (4.6, 1), (0, 14)
    C, UL, UR, LL, LR = (0.5, 1.5), (-1.7, -7), (1.9, -6.6), (-1.8, 7.2), (1.9, 7)
    facets = [  # (points, fill), back to front
        ((T, UL, L), "#cddafe"), ((T, UR, UL), "#eef2ff"), ((T, R, UR), "#93a6f4"),
        ((UL, C, L), "#a8bcf6"), ((UL, UR, C), "#c2d1fb"), ((UR, R, C), "#7383ef"),
        ((L, C, LL), "#8fa7ef"), ((L, LL, B), "#7088e0"), ((C, LR, LL), "#5a6bdc"),
        ((LL, LR, B), "#4656c9"), ((C, R, LR), "#3c4bbd"), ((LR, R, B), "#27318a"),
    ]
    poly = lambda pts: " ".join(f"{x},{y}" for x, y in pts)
    body = "".join(f'<polygon points="{poly(p)}" fill="{f}"/>' for p, f in facets)
    edges = "".join(f'<path d="M{a[0]} {a[1]} L{b[0]} {b[1]}" stroke="#ffffff" stroke-width="0.35" opacity="0.55"/>'
                    for a, b in ((T, C), (UL, C), (UR, C), (L, C), (R, C), (LL, C), (LR, C), (UL, UR), (LL, LR), (UL, L), (LL, B), (LR, B)))
    return (f'<svg width="{h * 14 // 30}" height="{h}" viewBox="-7.47 -18 14.93 32" overflow="visible" aria-hidden="true"><defs>'
            f'<radialGradient id="crCore{n}" cx="0.45" cy="0.42" r="0.5"><stop offset="0" stop-color="#ffffff" stop-opacity="0.3"/>'
            f'<stop offset="1" stop-color="#ffffff" stop-opacity="0"/></radialGradient>'
            f'<linearGradient id="crShade{n}" x1="0" y1="0" x2="1" y2="1"><stop offset="0.45" stop-color="#1b1f6b" stop-opacity="0"/>'
            f'<stop offset="1" stop-color="#1b1f6b" stop-opacity="0.35"/></linearGradient>'
            f'<filter id="crGlow{n}" x="-120%" y="-70%" width="340%" height="240%">'
            f'<feDropShadow dx="0" dy="0" stdDeviation="1.1" flood-color="#cfe0ff" flood-opacity="0.55"/>'
            f'<feDropShadow dx="0" dy="0" stdDeviation="4" flood-color="#8fb4ff" flood-opacity="0.6"/></filter></defs>'
            f'<g filter="url(#crGlow{n})">{body}'
            f'<polygon points="{poly((T, L, B, R))}" fill="url(#crShade{n})"/>'
            f'<ellipse cx="-0.4" cy="-3" rx="3" ry="9" fill="url(#crCore{n})"/>'
            f'{edges}'
            f'<path d="M-3.4 -2 L-0.9 -13.5" stroke="#ffffff" stroke-width="0.5" opacity="0.8" stroke-linecap="round"/>'
            f'<polygon points="{poly((C, LR, LL))}" fill="#f0c6ff" opacity="0.18"/>'
            f'<polygon points="{poly((T, L, B, R))}" fill="none" stroke="#ffffff" stroke-width="0.45" stroke-linejoin="round" opacity="0.9"/></g>'
            f'<path d="M-2.4 -10.6 L-2.05 -9.3 L-0.75 -8.95 L-2.05 -8.6 L-2.4 -7.3 L-2.75 -8.6 L-4.05 -8.95 L-2.75 -9.3 Z" fill="#ffffff" opacity="0.95"/>'
            f'</svg>')


def sparkles(seed=0, n=14):
    """Four-point sparkles; engine.js twinkles each by its data-tw phase."""
    out = []
    for i in range(n):
        x, y, s = (i * 137 + seed * 53) % 780 + 10, (i * 89 + seed * 31) % 430 + 10, 3 + (i * 7 + seed) % 5
        k = s * .28
        out.append(f'<path data-tw="{(i * 1.7 + seed) % 6.28:.2f}" d="M{x} {y - s} L{x + k} {y - k} L{x + s} {y} L{x + k} {y + k} L{x} {y + s} '
                   f'L{x - k} {y + k} L{x - s} {y} L{x - k} {y - k} Z" fill="{(ACCENT, SKY, INK)[i % 3]}" opacity="0.3"/>')
    return at("inset: 0", f'<svg width="800" height="450" viewBox="0 0 800 450" aria-hidden="true">{"".join(out)}</svg>')


def label(text):
    return f'<div style="{MONO}; font-size: 11px; letter-spacing: 0.14em; color: {ACCENT}">{text}</div>'


def bubble(text, user=False, pop=None):
    p = f' data-pop="{pop}"' if pop is not None else ""
    if user:
        return (f'<div{p} style="align-self: flex-end; padding: 9px 13px; border-radius: 14px 14px 4px 14px; background: {USER_BUBBLE}; '
                f'border: 1px solid rgba({ACCENT_RGB},0.45); font-size: 13.5px; color: {INK}">{text}</div>')
    return (f'<div{p} style="display: flex; gap: 8px; align-items: flex-start">{crystal(20)}<div style="padding: 9px 13px; '
            f'border-radius: 14px 14px 14px 4px; background: {MANA_BUBBLE}; border: 1px solid {BORDER}; font-size: 13.5px; '
            f'line-height: 1.45; color: {INK}">{text}</div></div>')


def card(inner, extra="", pop=0.12):
    """Glass card on the right-hand stage; slides in (engine.js [data-slide]) rather than popping."""
    return (f'<div data-slide="{pop:.2f}" style="position: absolute; {CARD}; {SHAPE}; border-radius: 20px; padding: 20px 22px; '
            f'display: flex; flex-direction: column; gap: 12px; {extra}">{inner}</div>')


def norm(tok):
    return tok.strip().strip(".,!?\"'“”~").lower()


class Words:
    """Word start times from whisper (-ml 1 -sow), searched as phrases in spoken order."""

    def __init__(self, path, offset=0.0):
        raw = json.loads(path.read_text(encoding="utf-8"))["transcription"]
        self.w = [(norm(x["text"]), x["offsets"]["from"] / 1000 + offset) for x in raw if norm(x["text"])]

    def __call__(self, phrase, after=0.0):
        toks = [norm(t) for t in phrase.split()]
        for i in range(len(self.w) - len(toks) + 1):
            if self.w[i][1] >= after - 1e-6 and all(self.w[i + j][0] == t for j, t in enumerate(toks)):
                return self.w[i][1]
        raise KeyError(f"cue not found in the narration: {phrase!r} after {after:.2f}s")


def row(icon, text, pop, sub=None, done=None):
    """List row. With done=t it starts as a pending step (spinning ring, dimmed text) and ticks over at t."""
    s = f'<div style="font-size: 11.5px; color: {MUTED}">{sub}</div>' if sub else ""
    badge = (f'background: rgba({ACCENT_RGB},0.18); color: {ACCENT}; font-size: 12px; font-weight: 600')
    if done is None:
        mark, dim = f'<div style="width: 22px; height: 22px; border-radius: 50%; display: grid; place-items: center; {badge}">{icon}</div>', ""
    else:
        mark = (f'<div style="position: relative; width: 22px; height: 22px">'
                f'<div data-spin="1" data-off="{done:.2f}" style="position: absolute; inset: 2px; border-radius: 50%; border: 2px solid rgba({ACCENT_RGB},0.25); '
                f'border-top-color: {SKY}"></div>'
                f'<div data-pop="{done:.2f}" style="position: absolute; inset: 0; border-radius: 50%; display: grid; place-items: center; {badge}; '
                f'background: {ACCENT}; color: {GROUND}">{icon}</div></div>')
        dim = f' data-dim="{done:.2f}"'
    return (f'<div data-pop="{pop:.2f}" style="display: flex; align-items: center; gap: 10px; {SHAPE}; box-shadow: none; border-radius: 10px; padding: 8px 12px">'
            f'{mark}<div{dim}><div style="font-size: 13.5px; color: {INK}">{text}</div>{s}</div></div>')


_svg_ids = itertools.count()

# 24x24 stroke icons (feather-style), drawn in currentColor
ICON = {
    "phone": '<rect x="7" y="2" width="10" height="20" rx="2"/><path d="M11 18h2"/>',
    "chat": '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
    "send": '<path d="M22 2L11 13"/><path d="M22 2l-7 20-4-9-9-4z"/>',
    "gem": '<path d="M12 2l7 6-3 14H8L5 8z"/><path d="M5 8h14"/>',
    "mail": '<rect x="2" y="4" width="20" height="16" rx="2"/><path d="M22 6l-10 7L2 6"/>',
    "calendar": '<rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/>',
    "globe": '<circle cx="12" cy="12" r="10"/><path d="M2 12h20M12 2a15 15 0 0 1 0 20M12 2a15 15 0 0 0 0 20"/>',
    "doc": '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6M8 13h8M8 17h6"/>',
    "bell": '<path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.7 21a2 2 0 0 1-3.4 0"/>',
    "tool": '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.8-3.8a6 6 0 0 1-7.9 7.9l-6.9 6.9a2.1 2.1 0 0 1-3-3l6.9-6.9a6 6 0 0 1 7.9-7.9z"/>',
    "image": '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/>',
    "chart": '<path d="M23 6l-9.5 9.5-5-5L1 18"/><path d="M17 6h6v6"/>',
    "play": '<path d="M6 3l14 9-14 9z"/>',
    "cloud": '<path d="M18 10h-1.3A8 8 0 1 0 9 20h9a5 5 0 0 0 0-10z"/>',
    "shield": '<path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z"/><path d="M9 12l2 2 4-4"/>',
}


def icon(name, size=14, color="currentColor", width=1.8):
    return (f'<svg width="{size}" height="{size}" viewBox="0 0 24 24" fill="none" stroke="{color}" stroke-width="{width}" '
            f'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="flex: none">{ICON[name]}</svg>')


def scene(kind, h=140):
    """A little game screenshot, drawn: night sky, moon, three mountain layers. kind='cave' adds a cave
    mouth and a traveller (the translate demo); kind='boss' adds an Ice Golem, the player and a boss bar."""
    n = next(_svg_ids)
    g = (f'<defs><linearGradient id="sky{n}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#151a52"/>'
         f'<stop offset="0.65" stop-color="#3d3586"/><stop offset="1" stop-color="#7a63b5"/></linearGradient>'
         f'<radialGradient id="moon{n}"><stop offset="0" stop-color="#f2eeff" stop-opacity="0.55"/><stop offset="1" stop-color="#f2eeff" stop-opacity="0"/></radialGradient>'
         f'<linearGradient id="far{n}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#7d6cc0"/><stop offset="1" stop-color="#4b4396"/></linearGradient>'
         f'<linearGradient id="mid{n}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#463f92"/><stop offset="1" stop-color="#2b2a6c"/></linearGradient>'
         f'<linearGradient id="ice{n}" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#e3f3ff"/><stop offset="0.5" stop-color="#8fc2f2"/><stop offset="1" stop-color="#4b74c9"/></linearGradient></defs>'
         f'<rect width="440" height="150" fill="url(#sky{n})"/>')
    g += "".join(f'<circle cx="{(i * 67) % 440}" cy="{(i * 29) % 70 + 4}" r="{0.6 + (i % 3) * 0.4}" fill="#fff" opacity="{0.35 + (i % 4) * 0.15}"/>' for i in range(26))
    g += f'<circle cx="352" cy="34" r="34" fill="url(#moon{n})"/><circle cx="352" cy="34" r="12" fill="#eee9ff"/><circle cx="347" cy="31" r="3" fill="#d6cff5"/>'
    lift = -26 if kind == "cave" else 0
    g += f'<g transform="translate(0 {lift})">'
    g += f'<path d="M0 100 L55 70 L95 88 L150 52 L205 84 L260 60 L320 90 L380 64 L440 82 L440 150 L0 150 Z" fill="url(#far{n})" opacity="0.8"/>'
    g += (f'<path d="M0 118 L70 84 L120 104 L185 72 L245 108 L300 86 L360 112 L440 96 L440 150 L0 150 Z" fill="url(#mid{n})"/>'
          f'<path d="M185 72 L172 79 L180 81 L186 77 L193 82 L199 78 Z M70 84 L60 89 L68 91 L74 88 Z" fill="#dfe9ff" opacity="0.85"/>')
    g += '<path d="M0 132 Q110 122 220 130 T440 128 L440 150 L0 150 Z" fill="#1a1c4c"/>'
    if kind == "cave":
        g += ('<path d="M318 150 L318 120 Q342 86 368 120 L368 150 Z" fill="#090b22"/>'
              '<path d="M318 120 Q342 86 368 120" fill="none" stroke="#5b52a6" stroke-width="2"/>'
              '<ellipse cx="343" cy="138" rx="12" ry="4" fill="#a3d2fa" opacity="0.25"/>'
              # the traveller: cape, head, hair and a little staff light
              '<path d="M104 132 L112 108 L120 132 Z" fill="#c6aae0"/><circle cx="112" cy="104" r="6" fill="#f6e9ff"/>'
              '<path d="M106 103 Q112 94 118 103 Q115 99 112 100 Q109 99 106 103 Z" fill="#7d6cc0"/>'
              '<path d="M124 108 L124 132" stroke="#c9b48a" stroke-width="1.6"/><circle cx="124" cy="106" r="3" fill="#a3d2fa"/>'
              '<circle cx="124" cy="106" r="8" fill="#a3d2fa" opacity="0.25"/>')
    g += '</g>' + (f'<rect y="{150 + lift}" width="440" height="{-lift}" fill="#1a1c4c"/>' if lift else "")
    if kind == "boss":
        g += (f'<g transform="translate(300 54)">'  # the Ice Golem: faceted crystal body, glowing eyes
              f'<path d="M-30 30 L-46 62 L-36 66 L-22 40 Z" fill="url(#ice{n})"/><path d="M38 30 L56 60 L46 66 L30 40 Z" fill="url(#ice{n})"/>'
              f'<path d="M-24 20 L0 8 L32 20 L36 58 L18 80 L-16 80 L-30 56 Z" fill="url(#ice{n})"/>'
              f'<path d="M0 8 L4 50 L-24 20 Z M4 50 L36 58 L32 20 Z" fill="#ffffff" opacity="0.25"/>'
              f'<path d="M-10 -6 L14 -10 L22 8 L0 16 L-14 8 Z" fill="url(#ice{n})"/>'
              f'<circle cx="-2" cy="3" r="2.2" fill="#a3f0ff"/><circle cx="11" cy="1" r="2.2" fill="#a3f0ff"/>'
              f'<circle cx="-2" cy="3" r="6" fill="#a3f0ff" opacity="0.3"/><circle cx="11" cy="1" r="6" fill="#a3f0ff" opacity="0.3"/></g>'
              # the player, sword raised
              '<path d="M94 134 L101 112 L108 134 Z" fill="#c6aae0"/><circle cx="101" cy="108" r="5.5" fill="#f6e9ff"/>'
              '<path d="M108 118 L122 100" stroke="#e6ecff" stroke-width="2.2" stroke-linecap="round"/>'
              # ice shards and the boss bar
              '<path d="M220 134 L226 118 L231 134 Z M380 136 L386 122 L390 136 Z" fill="#9cc8f5" opacity="0.8"/>'
              '<rect x="120" y="10" width="200" height="6" rx="3" fill="#0b0d2a" opacity="0.8"/><rect x="120" y="10" width="138" height="6" rx="3" fill="#e0707a"/>'
              '<text x="220" y="28" text-anchor="middle" font-family="Geist Mono, monospace" font-size="8" letter-spacing="1.5" fill="#f3ecfa">ICE GOLEM</text>')
    return f'<svg width="100%" height="{h}" viewBox="0 0 440 150" preserveAspectRatio="xMidYMid slice" aria-hidden="true" style="display: block">{g}</svg>'


def window(title, inner, h=140):
    """A game window: title bar with traffic lights over the scene."""
    return (f'<div style="border-radius: 12px; overflow: hidden; border: 1px solid rgba({ACCENT_RGB},0.3); box-shadow: 0 8px 24px rgba(0,0,0,0.4)">'
            f'<div style="display: flex; align-items: center; gap: 5px; padding: 6px 10px; background: #0f1236">'
            + "".join(f'<span style="width: 7px; height: 7px; border-radius: 50%; background: {c}"></span>' for c in ("#e0707a", "#e8c46a", "#7fcf8f"))
            + f'<span style="margin-left: 8px; {MONO}; font-size: 10px; color: {MUTED}">{title}</span></div>'
            f'<div style="position: relative; height: {h}px">{inner}</div></div>')


def screens(w, cue):
    """Layer markup per screen key. w(phrase, after) -> when a phrase is spoken; cue[key] -> the screen's cue time."""
    L = {}
    # reveal: soft bloom, blurred light shafts, two light rings, particles that stream into the
    # crystal and star sparkles flung out by the burst; engine.js animates all of it from t
    stops, ang, i = [], 0.0, 0
    while ang < 360:
        wd, gap = 3 + (i * 7) % 6, 7 + (i * 11) % 15
        col = f"rgba({ACCENT_RGB},0.26)" if i % 2 else f"rgba({SKY_RGB},0.22)"
        stops += [f"rgba(0,0,0,0) {ang:.1f}deg", f"{col} {ang + wd / 2:.1f}deg", f"rgba(0,0,0,0) {ang + wd:.1f}deg"]
        ang, i = ang + wd + gap, i + 1
    shafts = (f"left: -50px; top: -232px; width: 900px; height: 900px; background: conic-gradient(from 0deg at 50% 50%, {', '.join(stops)}); "
              f"-webkit-mask-image: radial-gradient(circle, rgba(0,0,0,0) 5%, #000 20%, #000 34%, rgba(0,0,0,0) 62%); "
              f"mask-image: radial-gradient(circle, rgba(0,0,0,0) 5%, #000 20%, #000 34%, rgba(0,0,0,0) 62%); filter: blur(3px); opacity: 0")
    ring = (f"left: 340px; top: 158px; width: 120px; height: 120px; border-radius: 50%; border: 2px solid rgba({SKY_RGB},0.95); "
            f"box-shadow: 0 0 18px rgba({SKY_RGB},0.85), inset 0 0 14px rgba({ACCENT_RGB},0.7); opacity: 0")
    parts = "".join(
        f'<div data-pt="{i * 2.39996:.3f},{230 + (i * 53) % 230},{(i * 0.0277) % 0.55 + 0.05:.3f},{0.55 + (i * 13 % 7) * 0.06:.2f}" '
        f'style="position: absolute; left: -2.5px; top: -2.5px; width: {4 + i % 3}px; height: {4 + i % 3}px; border-radius: 50%; background: {(INK, SKY, ACCENT)[i % 3]}; '
        f'box-shadow: 0 0 8px 2px rgba({SKY_RGB},0.85); opacity: 0"></div>' for i in range(64))
    stars = "".join(
        f'<svg data-bs="{2 * math.pi * i / 28 + 0.3 * math.sin(i * 1.7):.3f},{150 + (i * 37) % 190},{1 if i % 2 else -1}" width="{s}" height="{s}" viewBox="-10 -10 20 20" '
        f'aria-hidden="true" style="position: absolute; left: {-s / 2:.0f}px; top: {-s / 2:.0f}px; opacity: 0; overflow: visible">'
        f'<path d="M0 -10 L2.2 -2.2 L10 0 L2.2 2.2 L0 10 L-2.2 2.2 L-10 0 L-2.2 -2.2 Z" fill="{(INK, SKY, ACCENT)[i % 3]}"/></svg>'
        for i, s in ((i, 8 + (i * 5) % 9) for i in range(28)))
    L["reveal"] = (
        sparkles(1, 22)
        + at(shafts, id="shafts")
        + at(f"left: 100px; top: -82px; width: 600px; height: 600px; border-radius: 50%; opacity: 0; "
             f"background: radial-gradient(circle, rgba(247,242,255,0.55) 0%, rgba({ACCENT_RGB},0.32) 16%, rgba({SKY_RGB},0.14) 34%, rgba(13,17,49,0) 62%)", id="bloom")
        + at(ring, id="ring1") + at(ring, id="ring2")
        + parts
        + at("left: 379px; top: 168px", crystal(90), id="revealCrystal")
        + stars
        + at(f"inset: 0; opacity: 0; background: radial-gradient(circle at 50% 48%, #f7f2ff 0%, rgba({ACCENT_RGB},0.8) 18%, rgba({SKY_RGB},0.3) 36%, rgba(13,17,49,0) 58%)", id="flash"))

    c = cue["name"]
    title = "".join(f'<span data-pop="{c + 0.2 + i * 0.09:.2f}" style="display: inline-block">{ch}</span>' for i, ch in enumerate("Mana"))
    L["name"] = (
        sparkles(2)
        + at("left: 320px; right: 30px; top: 50%; transform: translateY(-58%); display: flex; flex-direction: column; gap: 4px",
             f'<div style="display: flex; align-items: center; gap: 16px"><div data-pop="{c + 0.1:.2f}">{crystal(56)}</div>'
             f'<div style="{DISPLAY}; font-size: 104px; font-weight: 500; line-height: 1; letter-spacing: 0.02em; color: {INK}">{title}</div></div>'
             f'<div data-pop="{c + 0.75:.2f}" style="font-family: \'Noto Sans JP\', sans-serif; font-size: 30px; color: {ACCENT}; margin-left: 4px">マナ</div>'
             f'<div data-pop="{w("desktop companion", c):.2f}" style="font-size: 17px; color: {MUTED}; margin-top: 10px; margin-left: 4px">your desktop companion</div>'
             f'<div data-pop="{w("live right here", c):.2f}" style="font-size: 14px; color: {ACCENT}; margin-top: 6px; margin-left: 4px">#ManaAI</div>'))

    c = cue["setup"]
    L["setup"] = sparkles(3) + card(
        label("SETUP WIZARD")
        + f'<div data-pop="{c + 0.3:.2f}" style="display: flex; align-items: center; gap: 10px; {MONO}; font-size: 13px; color: {INK}; '
          f'background: rgba({ACCENT_RGB},0.12); border: 1px dashed rgba({ACCENT_RGB},0.6); border-radius: 10px; padding: 10px 12px">'
          f'<span style="font-size: 16px">⬇</span>Mana-win-Setup.exe</div>'
        + row("✓", "Local AI model found", c + 0.45, "no terminal needed", done=w("no terminal", c))
        + row("✓", "Voice and avatar ready", c + 0.6, done=w("no terminal", c) + 0.6)
        + row("↻", "Updates itself", c + 0.75, "delta updates in the background", done=w("updated", c)),
        pop=c + 0.1)

    c = cue["talk"]
    reply = "Hi hi! Tea first, then we tackle your list?".split()
    t0, t1 = w("talk back", c), w("thinking", c)
    stream = " ".join(f'<span data-fade="{t0 + (t1 - t0) * i / len(reply):.2f}">{x}</span>' for i, x in enumerate(reply))
    L["talk"] = sparkles(4) + card(
        label("VOICE CHAT")
        + bubble("“Mana, what's on today?”", user=True, pop=w("talk to me", c))
        + bubble(stream, pop=t0)
        + f'<div data-pop="{c + 0.4:.2f}" style="display: flex; align-items: center; gap: 10px; {MONO}; font-size: 11px; color: {SKY}">'
          f'<span id="speakDot" style="width: 7px; height: 7px; border-radius: 50%; background: {SKY}"></span>'
          f'<div style="display: flex; align-items: center; gap: 2px; height: 22px">'
          + "".join(f'<span data-wave="{i}" style="width: 3px; height: 22px; border-radius: 2px; background: {SKY}; scale: 1 0.15"></span>' for i in range(28))
          + '</div>speaking while she writes</div>',
        pop=c + 0.1)

    c = cue["screen"]
    seen, tr = w("see your screen", c), w("translate", c)
    brackets = "".join(
        f'<div style="position: absolute; {v}: -5px; {hz}: -5px; width: 12px; height: 12px; border-{v}: 2px solid {SKY}; border-{hz}: 2px solid {SKY}; '
        f'border-{v}-{hz}-radius: 4px"></div>' for v in ("top", "bottom") for hz in ("left", "right"))
    L["screen"] = sparkles(5) + card(
        label("SCREEN · TRANSLATE  Ctrl+Alt+Shift+J")
        + window("Starfall Saga", scene("cave", 160)
          + f'<div data-sweep="{seen:.2f}" style="position: absolute; left: 0; right: 0; height: 2px; background: {SKY}; '
            f'box-shadow: 0 0 12px 3px rgba({SKY_RGB},0.6)"></div>'
          + f'<div style="position: absolute; left: 12px; right: 12px; bottom: 10px; background: rgba(8,10,30,0.86); border: 1px solid rgba(255,255,255,0.25); '
            f'border-radius: 6px; padding: 8px 10px; font-family: \'Noto Sans JP\', sans-serif; font-size: 14px; color: #fff">'
            f'<span style="color: {SKY}">リナ：</span>この先の洞窟、気をつけてね！'
            f'<div data-pop="{seen + 0.5:.2f}" style="position: absolute; inset: 0">{brackets}</div></div>'
          + f'<div data-pop="{tr:.2f}" style="position: absolute; left: 12px; right: 12px; bottom: 10px; background: rgba(22,27,64,0.97); '
            f'border: 1.5px solid {ACCENT}; border-radius: 6px; padding: 8px 10px; font-size: 14px; color: {INK}; box-shadow: 0 0 18px rgba({SKY_RGB},0.45)">'
            f'<span style="color: {SKY}">Rina:</span> Be careful in the cave up ahead!</div>', 160)
        + bubble("That's Japanese. Translated it for you!", pop=w("for you", tr) + 0.2),
        pop=c + 0.1)

    c = cue["web"]
    srcs = [("W", "#7d9cf0", "wiki.ffxiv", "Patch notes 7.4"), ("r", "#e88a5a", "reddit.com", "Healer builds"), ("L", "#c6aae0", "lodestone", "Maintenance")]
    tb, rep = w("browse the web", c), w("proper report", c)
    tiles = "".join(
        f'<div data-pop="{tb + 0.4 * i:.2f}" style="flex: 1; {SHAPE}; box-shadow: none; border-radius: 10px; padding: 8px 9px; display: flex; flex-direction: column; gap: 5px">'
        f'<div style="display: flex; align-items: center; gap: 6px"><span style="width: 16px; height: 16px; border-radius: 4px; background: {col}; color: {GROUND}; '
        f'font: 700 10px Geist, sans-serif; display: grid; place-items: center">{ch}</span><span style="{MONO}; font-size: 10px; color: {MUTED}">{dom}</span></div>'
        f'<div style="font-size: 12px; color: {INK}">{tit}</div>'
        + "".join(f'<div style="height: 3px; border-radius: 2px; background: rgba({ACCENT_RGB},0.22); width: {wd}%"></div>' for wd in (90, 70))
        + '</div>' for i, (ch, col, dom, tit) in enumerate(srcs))
    links = "".join(  # three sources converging on the report, a light pulse running down each
        f'<path d="M{x} 0 C{x} 16 203 10 203 28" fill="none" stroke="rgba({ACCENT_RGB},0.35)" stroke-width="1.2"/>'
        f'<path data-dash="{rep - 0.55 + 0.1 * i:.2f}" pathLength="1" stroke-dasharray="0.25 2" d="M{x} 0 C{x} 16 203 10 203 28" fill="none" '
        f'stroke="{SKY}" stroke-width="2.2" stroke-linecap="round"/>' for i, x in enumerate((68, 203, 338)))
    L["web"] = sparkles(6) + card(
        label("DEEP RESEARCH · her own browser")
        + f'<div style="display: flex; align-items: center; gap: 9px; {SHAPE}; box-shadow: none; border-radius: 18px; padding: 7px 13px; font-size: 13px; color: {INK}">'
          f'{icon("globe", 14, SKY)}<span data-type="{c + 0.45:.2f}" data-until="{tb - 0.1:.2f}" data-text="patch 7.4 maintenance + healer builds"></span>'
          f'<span data-caret="{tb:.2f}" style="width: 1.5px; height: 15px; background: {SKY}"></span></div>'
        + f'<div style="display: flex; gap: 9px">{tiles}</div>'
        + f'<svg data-fade="{rep - 0.6:.2f}" width="100%" height="28" viewBox="0 0 406 28" aria-hidden="true" style="display: block; margin: -6px 0">{links}</svg>'
        + f'<div data-pop="{rep:.2f}" style="{SHAPE}; box-shadow: 0 0 24px rgba({SKY_RGB},0.18); border-color: rgba({SKY_RGB},0.5); border-radius: 10px; padding: 9px 12px">'
          f'<div style="display: flex; align-items: center; gap: 6px; {MONO}; font-size: 10px; letter-spacing: 0.1em; color: {SKY}">{icon("doc", 12, SKY)}REPORT</div>'
          f'<div style="font-size: 13px; line-height: 1.5; color: {INK}; margin-top: 3px">Patch 7.4 lands Tuesday; servers down 2–6am.'
        + "".join(f'<span data-pop="{w("sources included", c) + 0.15 * i:.2f}" style="display: inline-block; margin-left: 5px; {MONO}; font-size: 10px; '
                  f'color: {GROUND}; background: {SKY}; border-radius: 4px; padding: 0 5px">{i + 1}</span>' for i in range(3))
        + '</div></div>',
        pop=c + 0.1)

    c = cue["docs"]
    L["docs"] = sparkles(7) + card(
        label("DOCUMENTS")
        + bubble(f'<span style="{MONO}; font-size: 12px">📄 lease-renewal.pdf · 14 pages</span>', user=True, pop=w("documents", c))
        + bubble("Read it! Rent goes up 3%, and you need to reply by the 15th.", pop=w("read them", c)),
        pop=c + 0.1)

    c = cue["code"]
    L["code"] = sparkles(8) + card(
        label("PROPOSED FIX")
        + f'<div style="font-size: 15px; font-weight: 600; color: {INK}">Handle a missing date</div>'
        + f'<div style="{MONO}; font-size: 12px; color: {MUTED}; background: rgba(236,232,244,0.05); padding: 6px 8px; border-radius: 6px">−  const due = parse(input.date);</div>'
        + f'<div data-pop="{w("fix it", c):.2f}" style="{MONO}; font-size: 12px; color: {INK}; background: rgba({ACCENT_RGB},0.16); padding: 6px 8px; border-radius: 6px">+  const due = input.date ? parse(input.date) : null;</div>'
        + f'<div style="display: flex; gap: 10px"><div id="approve" style="position: relative; border-radius: 18px; padding: 8px 20px; background: {ACCENT}; color: {GROUND}; font: 600 13px Geist, system-ui, sans-serif">'
          f'<span data-off="{w("say yes", c) + 0.3:.2f}">Approve</span><span data-fade="{w("say yes", c) + 0.3:.2f}" style="position: absolute; inset: 0; display: grid; place-items: center">Approved ✓</span></div>'
        + f'<div style="border: 1.5px solid {BORDER}; border-radius: 18px; padding: 8px 20px; color: {MUTED}; font: 13px Geist, system-ui, sans-serif">Reject</div></div>',
        pop=c + 0.1)

    c = cue["game"]
    q, stuck, wiki = w("quiet", c), w("stuck", c), w("check the wiki", c)
    L["game"] = sparkles(9) + card(
        label("GAME MODE")
        + window("Starfall Saga · Frostspire", scene("boss", 150)
          + f'<div data-pop="{q:.2f}" style="position: absolute; left: 10px; top: 9px; display: flex; align-items: center; gap: 6px; padding: 4px 9px; '
            f'border-radius: 12px; background: rgba(8,10,30,0.8); border: 1px solid rgba({ACCENT_RGB},0.4); {MONO}; font-size: 10px; color: {ACCENT}">'
            f'<span style="width: 6px; height: 6px; border-radius: 50%; background: {ACCENT}"></span>Mana · quiet</div>'
          + f'<div style="position: absolute; left: 10px; right: 38%; bottom: 9px; display: flex; flex-direction: column; gap: 6px">'
            f'<div data-pop="{stuck:.2f}" style="align-self: flex-start; padding: 5px 10px; border-radius: 10px 10px 10px 3px; background: rgba(61,58,130,0.92); '
            f'border: 1px solid rgba({ACCENT_RGB},0.45); font-size: 11.5px; color: {INK}">“How do I beat the Ice Golem?”</div>'
            f'<div data-pop="{wiki:.2f}" style="display: flex; gap: 6px; align-items: flex-start; padding: 6px 10px; border-radius: 10px; background: rgba(13,17,49,0.92); '
            f'border: 1px solid {SKY}; box-shadow: 0 0 14px rgba({SKY_RGB},0.35); font-size: 11.5px; line-height: 1.4; color: {INK}">{crystal(16)}'
            f'<span><b style="color: {SKY}; font-weight: 600">Wiki:</b> weak to fire. Dodge left when it raises both arms!</span></div></div>', 150)
        + f'<div style="display: flex; flex-direction: column; gap: 6px">'
          f'<div style="display: flex; justify-content: space-between; {MONO}; font-size: 10px; color: {MUTED}"><span>GPU MEMORY</span>'
          f'<span><span style="color: {SKY}">■</span> your game  <span style="color: {ACCENT}">■</span> Mana</span></div>'
          f'<div style="display: flex; height: 9px; border-radius: 5px; overflow: hidden; background: #0f1236">'
          f'<div style="flex: 1; background: linear-gradient(90deg, #6fa8e8, {SKY})"></div>'
          f'<div data-bar="{q:.2f}" data-from="42" data-to="6" style="width: 42%; background: {ACCENT}; box-shadow: -2px 0 0 #0f1236"></div></div></div>',
        pop=c + 0.1)

    c = cue["everything"]
    nodes = [("Phone", "phone"), ("Discord", "chat"), ("Telegram", "send"), ("Obsidian", "gem"), ("Mail", "mail"), ("Calendar", "calendar"),
             ("Browser", "globe"), ("Documents", "doc"), ("Reminders", "bell"), ("MCP tools", "tool"), ("Image Gen", "image"), ("Markets", "chart")]
    hot = {"Phone": w("phone", c), "Discord": w("discord", c), "Telegram": w("telegram", c)}
    rest = w("pretty much everywhere", c)
    cx, cy, rx, ry = 240, 165, 196, 128
    pts = [(n, ic, cx + rx * math.cos(-math.pi / 2 + 2 * math.pi * i / len(nodes)), cy + ry * math.sin(-math.pi / 2 + 2 * math.pi * i / len(nodes)))
           for i, (n, ic) in enumerate(nodes)]
    when = {n: hot.get(n, rest + 0.05 * i) for i, (n, _, _, _) in enumerate(pts)}
    spokes = "".join(
        f'<path d="M{cx} {cy} Q{(cx + x) / 2 + (y - cy) * 0.18:.0f} {(cy + y) / 2 - (x - cx) * 0.18:.0f} {x:.0f} {y:.0f}" fill="none" '
        f'stroke="rgba({ACCENT_RGB},0.22)" stroke-width="1"/>'
        f'<path data-dash="{when[n] - 0.45:.2f}" pathLength="1" stroke-dasharray="0.3 2" d="M{cx} {cy} Q{(cx + x) / 2 + (y - cy) * 0.18:.0f} '
        f'{(cy + y) / 2 - (x - cx) * 0.18:.0f} {x:.0f} {y:.0f}" fill="none" stroke="{SKY}" stroke-width="2" stroke-linecap="round"/>'
        for n, _, x, y in pts)
    rings = (f'<ellipse cx="{cx}" cy="{cy}" rx="{rx}" ry="{ry}" fill="none" stroke="rgba({ACCENT_RGB},0.16)" stroke-dasharray="3 5"/>'
             f'<circle cx="{cx}" cy="{cy}" r="46" fill="none" stroke="rgba({SKY_RGB},0.25)"/><circle cx="{cx}" cy="{cy}" r="34" fill="rgba({SKY_RGB},0.06)" stroke="rgba({ACCENT_RGB},0.35)"/>')
    chips = "".join(
        at(f"left: {x:.0f}px; top: {y:.0f}px; transform: translate(-50%, -50%)",
           f'<div data-dim="{when[n]:.2f}" data-min="0.4" style="display: flex; align-items: center; gap: 5px; white-space: nowrap; padding: 4px 9px; border-radius: 12px; '
           f'background: rgba(22,27,64,0.95); border: 1px solid {"rgba(163,210,250,0.75)" if n in hot else f"rgba({ACCENT_RGB},0.3)"}; '
           f'{"box-shadow: 0 0 14px rgba(163,210,250,0.45);" if n in hot else ""} font-size: {12 if n in hot else 10.5}px; '
           f'font-weight: {600 if n in hot else 400}; color: {INK}">{icon(ic, 13 if n in hot else 11, SKY if n in hot else ACCENT)}{n}</div>',
           pop=round(c + 0.25 + 0.04 * i, 2))
        for i, (n, ic, x, y) in enumerate(pts))
    L["everything"] = sparkles(10) + at(
        "left: 300px; top: 58px; width: 480px; height: 330px",
        f'<svg width="480" height="330" viewBox="0 0 480 330" aria-hidden="true" style="position: absolute; inset: 0; overflow: visible">{rings}{spokes}</svg>'
        + chips + at(f"left: {cx - 15}px; top: {cy - 32}px", crystal(64), pop=c + 0.05), fade=c + 0.1)

    c = cue["memory"]
    mems = ["beat the Ice Golem together", "you like your tea sweet", "call Mum at 8"]
    L["memory"] = sparkles(11, 20) + card(
        label("MEMORY")
        + "".join(f'<div data-pop="{c + 0.35 + i * 0.45:.2f}" style="{SHAPE}; box-shadow: none; border-radius: 10px; padding: 7px 11px; font-size: 13px; color: {INK}">{m}</div>'
                  for i, m in enumerate(mems))
        + f'<div data-pop="{w("together", c):.2f}" style="display: flex; align-items: center; gap: 10px; margin-top: 4px">{crystal(30)}'
          f'<div style="font-size: 13px; color: {MUTED}">remembered, on your PC</div></div>',
        pop=c + 0.1)

    c = cue["tease"]
    L["tease"] = sparkles(12, 26) + at(
        f"right: 40px; top: 60px; {DISPLAY}; font-style: italic; font-size: 34px; color: {ACCENT}; transform: rotate(-6deg)",
        "hehe~", pop=w("just a little", c))

    c = cue["promise"]
    st = w("everything stays", c)
    data_chips = [("memories", 92, 52), ("chats", 196, 44), ("files", 82, 98), ("voice", 204, 96)]
    pc = (f'<rect x="14" y="8" width="262" height="124" rx="12" fill="rgba(13,17,49,0.6)" stroke="{ACCENT}" stroke-width="1.5"/>'
          f'<path d="M120 132 L112 148 H178 L170 132" fill="none" stroke="{ACCENT}" stroke-width="1.5"/>'
          f'<text x="28" y="27" font-family="Geist Mono, monospace" font-size="9" letter-spacing="1.5" fill="{MUTED}">YOUR PC</text>'
          f'<ellipse cx="145" cy="74" rx="78" ry="34" fill="none" stroke="rgba({SKY_RGB},0.3)" stroke-dasharray="3 4"/>'
          f'<circle cx="145" cy="74" r="20" fill="rgba({SKY_RGB},0.12)"/>'
          + "".join(f'<g data-pop="{st + 0.15 * i:.2f}"><rect x="{x - 30}" y="{y - 10}" width="60" height="20" rx="10" fill="#1c2250" stroke="rgba({ACCENT_RGB},0.5)"/>'
                    f'<text x="{x}" y="{y + 3.5}" text-anchor="middle" font-family="Geist, sans-serif" font-size="10" fill="{INK}">{t}</text></g>'
                    for i, (t, x, y) in enumerate(data_chips))
          + f'<g transform="translate(346 52) scale(1.9)" opacity="0.5">'
            f'<path d="M18 10h-1.3A8 8 0 1 0 9 20h9a5 5 0 0 0 0-10z" fill="none" stroke="{MUTED}" stroke-width="1.3"/></g>'
          f'<text x="369" y="112" text-anchor="middle" font-family="Geist Mono, monospace" font-size="9" letter-spacing="1" fill="{MUTED}">CLOUD</text>'
          f'<path d="M282 74 L336 74" stroke="{MUTED}" stroke-width="1.5" stroke-dasharray="4 4" opacity="0.6"/>'
          f'<g data-pop="{w("your pc", st):.2f}"><circle cx="309" cy="74" r="11" fill="#2a1430" stroke="{ERR}" stroke-width="1.5"/>'
          f'<path d="M304 69 L314 79 M314 69 L304 79" stroke="{ERR}" stroke-width="2" stroke-linecap="round"/></g>')
    L["promise"] = sparkles(13) + card(
        f'<div style="position: relative; height: 150px"><svg width="406" height="150" viewBox="0 0 406 150" aria-hidden="true" style="position: absolute; inset: 0">{pc}</svg>'
        f'<div style="position: absolute; left: 138px; top: 56px">{crystal(34)}</div></div>'
        f'<div style="display: flex; align-items: center; gap: 10px">{icon("shield", 26, ACCENT, 1.6)}'
        f'<div style="{DISPLAY}; font-size: 28px; font-weight: 500; line-height: 1.15; color: {INK}">Runs on your PC.</div></div>'
        f'<div data-pop="{w("always", c):.2f}" style="font-size: 14px; color: {MUTED}">Nothing leaves it unless you say so. Export or delete your data anytime.</div>',
        pop=st - 0.25)

    c = cue["launch"]
    otsu = w("otsumana", c)
    L["launch"] = sparkles(14, 26) + at(
        "left: 320px; right: 30px; top: 50%; transform: translateY(-58%); display: flex; flex-direction: column; gap: 10px",
        f'<div data-pop="{c + 0.1:.2f}" style="display: flex; align-items: center; gap: 12px">{crystal(44)}'
        f'<div style="{DISPLAY}; font-size: 64px; font-weight: 500; line-height: 1; color: {INK}">Mana <span style="color: {ACCENT}">1.0</span></div></div>'
        f'<div data-pop="{w("out now", c):.2f}" style="align-self: flex-start; font-size: 15px; font-weight: 600; letter-spacing: 0.12em; color: {GROUND}; '
        f'background: {SKY}; border-radius: 6px; padding: 4px 10px">OUT NOW · WINDOWS</div>'
        f'<div data-pop="{otsu:.2f}" style="{DISPLAY}; font-style: italic; font-size: 30px; color: {ACCENT}">Otsumana~!</div>'
        f'<div data-pop="{otsu + 0.5:.2f}" style="align-self: flex-start; {MONO}; font-size: 15px; color: {ACCENT}; padding: 7px 14px; border-radius: 18px; '
        f'border: 1px solid rgba({ACCENT_RGB},0.5); background: rgba({ACCENT_RGB},0.10)">github.com/Yuuzulight/Mana</div>'
        f'<div data-pop="{otsu + 0.7:.2f}" style="font-size: 13px; color: {MUTED}">#ManaAI · Open source · Apache 2.0</div>')
    L["launch"] += at(f"left: 320px; right: 30px; top: 12px; text-align: left; font-size: 9.5px; color: {MUTED}",
                      "Avatar: DeepSeek-chan (大肥鱼) · art 神宫凉子 · Live2D 霓虹猫_NeonNeko · Music: “I'm Fine”, Michael Ramir C.",
                      fade=c + 0.6)
    return L


def bokeh(n=11):
    """Soft out-of-focus lights drifting behind everything; engine.js moves each by its data-bk seed."""
    out = []
    for i in range(n):
        r = 28 + (i * 37) % 60
        col = (ACCENT_RGB, SKY_RGB)[i % 2]
        out.append(f'<div data-bk="{i}" style="position: absolute; left: {(i * 173) % 800 - r}px; top: {(i * 97) % 450 - r}px; width: {2 * r}px; height: {2 * r}px; '
                   f'border-radius: 50%; background: radial-gradient(circle, rgba({col},0.16), rgba({col},0) 70%)"></div>')
    return "".join(out)


def snap(t, beat, tol):
    b = round(t / beat) * beat
    return b if abs(b - t) <= tol else t


def main():
    tl = json.loads((HERE / "timeline.json").read_text(encoding="utf-8"))
    intro = tl.get("intro", 0.0)  # music-only opening; the take starts this late in the video
    w = Words(HERE / tl["words"], intro)
    narration = HERE / tl["narration"]
    total = intro + librosa.get_duration(path=narration) + tl["tail"]
    beat = tl["bar_dur"] / 4

    cue, starts, after = {}, [], 0.0
    for s in tl["screens"]:
        if s["cue"] is None:
            cue[s["key"]], start = 0.0, 0.0
        else:
            cue[s["key"]] = after = w(s["cue"], after)
            start = min(snap(max(0.0, after - tl["lead"]), beat, tl["snap"]), after - 0.05)  # never after her first word
        starts.append(start)
    screens_out = [{"key": s["key"], "start": round(a, 3), "end": round(b, 3)}
                   for s, a, b in zip(tl["screens"], starts, starts[1:] + [total])]

    # expressions, gestures and nods, each phrase searched after the previous one (spoken order)
    events, hops, after = [], [], 0.0
    for e in tl["events"]:
        if "t" in e:
            at_t = e["t"]
        else:
            after = w(e["at"], after)
            at_t = after + e.get("dt", 0.0)
        events.append({"t": round(at_t, 3), "pose": e["pose"]})
        if e.get("hop"):
            hops.append(round(at_t, 3))
    events.sort(key=lambda e: e["t"])
    gestures = []
    for g in tl["gestures"]:
        a = w(g["from"])
        gestures.append({"move": g["move"], "start": round(a + g.get("dt", 0.0), 3),
                         "end": round(w(g["to"], a) + g.get("to_dt", 0.0), 3)})
    nods, after = [], 0.0
    for n in tl["nods"]:
        after = w(n, after)
        nods.append(round(after, 3))

    # subtitle lines (whisper segments), each carrying its words' start times for the karaoke fill
    segs = json.loads((HERE / tl["segments"]).read_text(encoding="utf-8"))["transcription"]
    raw_words = [(x["text"].strip(), x["offsets"]["from"] / 1000 + intro)
                 for x in json.loads((HERE / tl["words"]).read_text(encoding="utf-8"))["transcription"] if x["text"].strip()]
    lines_out = []
    for x in segs:
        a, b = x["offsets"]["from"] / 1000 + intro, x["offsets"]["to"] / 1000 + intro
        ws = [[tl["subtitles"].get(tx, tx), round(ts, 3)] for tx, ts in raw_words if a - 0.05 <= ts < b]
        if ws:
            lines_out.append({"start": a, "end": b, "words": ws})

    y, sr = librosa.load(narration, sr=22050, mono=True)
    hop = sr // FPS
    rms = librosa.feature.rms(y=y, frame_length=hop * 2, hop_length=hop, center=True)[0]
    rms = rms / (np.percentile(rms, 98) + 1e-9)
    mouth = np.zeros(int(math.ceil(total * FPS)) + 1)
    m = np.clip((rms - 0.08) / 0.92, 0, 1) ** 0.6
    k = int(round(intro * FPS))
    mouth[k:k + len(m)] = m[:len(mouth) - k]

    OUT.mkdir(exist_ok=True)
    (OUT / "data.json").write_text(json.dumps({
        "fps": FPS, "duration": round(total, 3), "screens": screens_out, "lines": lines_out, "events": events,
        "gestures": gestures, "nods": nods, "hops": hops,
        "reveal": {"burst": round(max(0.6, intro - beat), 4), "beat": round(beat, 4)},
        "cues": {"yes": w("say yes"), "speakFrom": w("talk back"), "speakTo": w("thinking") + 0.6},
        "mouth": [round(float(v), 3) for v in mouth],
    }, ensure_ascii=False), encoding="utf-8")

    layers = "\n".join(f'<div class="layer" id="L-{k}" data-key="{k}">{html}</div>' for k, html in screens(w, cue).items())
    (OUT / "index.html").write_text(PAGE.format(GROUND=GROUND, INK=INK, layers=layers, bokeh=bokeh()), encoding="utf-8")
    print(f"{len(screens_out)} screens, {len(events)} pose events, {len(lines_out)} subtitles, {total:.2f}s")
    for s in screens_out:
        print(f"  {s['key']:<11} {s['start']:6.2f} - {s['end']:6.2f}")


PAGE = """<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Mana debut</title>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Fraunces:ital,opsz,wght@0,9..144,500;1,9..144,500&family=Geist:wght@400;500;600&family=Geist+Mono:wght@400;500&family=Noto+Sans+JP:wght@400;500&family=Noto+Sans+SC:wght@400&display=swap">
<style>
html, body {{ margin: 0; background: {GROUND}; overflow: hidden; }}
.stage {{ position: absolute; left: 0; top: 0; width: 800px; height: 450px; transform: scale(2.4); transform-origin: 0 0;
         font-family: Geist, 'Noto Sans SC', system-ui, sans-serif; color: {INK}; }}
.layer {{ position: absolute; inset: 0; opacity: 0; }}
[data-pop] {{ transform-box: fill-box; transform-origin: center; }}
#avatar {{ position: absolute; left: 0; top: 0; width: 1920px; height: 1080px; }}
#sub {{ position: absolute; left: 50%; bottom: 16px; translate: -50% 0; text-align: center; font-size: 17px; font-weight: 500;
       line-height: 1.4; color: {INK}; background: linear-gradient(180deg, rgba(24,29,72,0.86), rgba(13,17,49,0.86));
       border: 1px solid rgba(198,170,224,0.28); box-shadow: 0 8px 24px rgba(0,0,0,0.45); padding: 6px 16px 7px; border-radius: 12px;
       opacity: 0; width: max-content; max-width: 450px; }}
#sub span {{ transition: none; }}
</style>
</head>
<body>
<div class="stage" id="stage" style="background: radial-gradient(ellipse at 50% 40%, #151a45 0%, {GROUND} 70%)">
<div id="herGlow" style="position: absolute; width: 560px; height: 560px; left: 0; top: 0; border-radius: 50%;
  background: radial-gradient(circle, rgba(163,210,250,0.20) 0%, rgba(198,170,224,0.12) 35%, rgba(13,17,49,0) 68%)"></div>
{bokeh}
{layers}
<div style="position: absolute; inset: 0; pointer-events: none; background: radial-gradient(ellipse at 50% 50%, rgba(0,0,0,0) 55%, rgba(4,6,20,0.55) 100%)"></div>
</div>
<canvas id="avatar" width="1920" height="1080"></canvas>
<canvas id="ghost" width="1920" height="1080" style="position: absolute; left: 0; top: 0; opacity: 0; filter: brightness(0) invert(1) drop-shadow(0 0 14px rgba(163,210,250,0.95)) drop-shadow(0 0 42px rgba(198,170,224,0.7))"></canvas>
<div class="stage"><div id="sub"></div></div>
<script src="/windows-launcher/assets/live2d/live2dcubismcore.min.js"></script>
<script src="/windows-launcher/node_modules/pixi.js/dist/browser/pixi.min.js"></script>
<script src="cubism4-patched.js"></script>
<script src="engine.js"></script>
</body>
</html>
"""


if __name__ == "__main__":
    main()
