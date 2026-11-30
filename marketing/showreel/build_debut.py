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
SHAPE = (f"background: {PANEL}; border: 1px solid {BORDER}; box-sizing: border-box; "
         f"box-shadow: 0 10px 32px rgba(0,0,0,0.45), 0 0 48px rgba({SKY_RGB},0.10)")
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
    needle-pointed shard, a pale lit face and a periwinkle face deepening to indigo, a glassy
    streak, a white rim and a soft blue glow. Same box and centre as before; the glow overflows it.
    Each copy gets its own gradient/filter ids so none depends on another screen's SVG."""
    n = next(_crystal_ids)
    return (f'<svg width="{h * 14 // 30}" height="{h}" viewBox="-7.47 -18 14.93 32" overflow="visible" aria-hidden="true"><defs>'
            f'<linearGradient id="crLit{n}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#f3f5ff"/><stop offset="1" stop-color="#b3c8f6"/></linearGradient>'
            f'<linearGradient id="crShade{n}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#a3b3f6"/>'
            f'<stop offset="0.6" stop-color="#7684f5"/><stop offset="1" stop-color="#3d4fbf"/></linearGradient>'
            f'<filter id="crGlow{n}" x="-80%" y="-60%" width="260%" height="220%">'
            f'<feDropShadow dx="0" dy="0" stdDeviation="2.5" flood-color="#8fb4ff" flood-opacity="0.7"/></filter></defs>'
            f'<g filter="url(#crGlow{n})">'
            f'<path d="M0 -18 L-4.6 1 L0 14 Z" fill="url(#crLit{n})"/>'
            f'<path d="M0 -18 L4.6 1 L0 14 Z" fill="url(#crShade{n})"/>'
            f'<path d="M1.1 -10 L2.9 0 L1.4 5 Z" fill="#ffffff" opacity="0.45"/>'
            f'<path d="M0 -18 L-4.6 1 L0 14 L4.6 1 Z" fill="none" stroke="#ffffff" stroke-width="0.9" stroke-linejoin="round" opacity="0.95"/>'
            f'</g></svg>')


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
    return at(f"{CARD}; {SHAPE}; border-radius: 20px; padding: 20px 22px; display: flex; flex-direction: column; gap: 12px; {extra}",
              inner, pop=pop)


def norm(tok):
    return tok.strip().strip(".,!?\"'“”~").lower()


class Words:
    """Word start times from whisper (-ml 1 -sow), searched as phrases in spoken order."""

    def __init__(self, path):
        raw = json.loads(path.read_text(encoding="utf-8"))["transcription"]
        self.w = [(norm(x["text"]), x["offsets"]["from"] / 1000) for x in raw if norm(x["text"])]

    def __call__(self, phrase, after=0.0):
        toks = [norm(t) for t in phrase.split()]
        for i in range(len(self.w) - len(toks) + 1):
            if self.w[i][1] >= after - 1e-6 and all(self.w[i + j][0] == t for j, t in enumerate(toks)):
                return self.w[i][1]
        raise KeyError(f"cue not found in the narration: {phrase!r} after {after:.2f}s")


def row(icon, text, pop, sub=None):
    s = f'<div style="font-size: 11.5px; color: {MUTED}">{sub}</div>' if sub else ""
    return (f'<div data-pop="{pop:.2f}" style="display: flex; align-items: center; gap: 10px; {SHAPE}; box-shadow: none; border-radius: 10px; padding: 8px 12px">'
            f'<div style="width: 22px; height: 22px; border-radius: 50%; display: grid; place-items: center; background: rgba({ACCENT_RGB},0.18); '
            f'color: {ACCENT}; font-size: 12px; font-weight: 600">{icon}</div><div><div style="font-size: 13.5px; color: {INK}">{text}</div>{s}</div></div>')


def screens(w, cue):
    """Layer markup per screen key. w(phrase, after) -> when a phrase is spoken; cue[key] -> the screen's cue time."""
    L = {}
    rays = "".join(f'<line x1="400" y1="215" x2="{400 + 460 * math.cos(a):.0f}" y2="{215 + 460 * math.sin(a):.0f}" '
                   f'stroke="{SKY if i % 2 else ACCENT}" stroke-width="{2 if i % 2 else 1}" opacity="{0.35 if i % 2 else 0.18}"/>'
                   for i, a in enumerate(k * math.pi / 12 for k in range(24)))
    L["reveal"] = (
        at("inset: 0", f'<svg width="800" height="450" viewBox="0 0 800 450" aria-hidden="true">{rays}</svg>', id="rays")
        + at("inset: 0", f'<svg width="800" height="450" viewBox="0 0 800 450" aria-hidden="true">'
                         f'<circle cx="400" cy="215" r="150" fill="{SKY}" opacity="0.10"/><circle cx="400" cy="215" r="80" fill="{ACCENT}" opacity="0.16"/></svg>',
             id="glow")
        + sparkles(1, 22)
        + at("left: 379px; top: 170px", crystal(90), id="revealCrystal")
        + at(f"inset: 0; background: radial-gradient(circle at 50% 48%, #f7f2ff 0%, rgba({ACCENT_RGB},0.85) 22%, rgba({SKY_RGB},0.35) 40%, rgba(13,17,49,0) 60%)", id="flash"))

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
        + f'<div data-pop="{w("one installer", c):.2f}" style="display: flex; align-items: center; gap: 10px; {MONO}; font-size: 13px; color: {INK}; '
          f'background: rgba({ACCENT_RGB},0.12); border: 1px dashed rgba({ACCENT_RGB},0.6); border-radius: 10px; padding: 10px 12px">'
          f'<span style="font-size: 16px">⬇</span>Mana-win-Setup.exe</div>'
        + row("✓", "Local AI model found", w("no terminal", c), "no terminal needed")
        + row("✓", "Voice and avatar ready", w("no terminal", c) + 0.45)
        + row("↻", "Updates itself", w("updated", c), "delta updates in the background"),
        pop=c + 0.1)

    c = cue["talk"]
    reply = "Hi hi! Tea first, then we tackle your list?".split()
    t0, t1 = w("talk back", c), w("thinking", c)
    stream = " ".join(f'<span data-fade="{t0 + (t1 - t0) * i / len(reply):.2f}">{x}</span>' for i, x in enumerate(reply))
    L["talk"] = sparkles(4) + card(
        label("VOICE CHAT")
        + bubble("“Mana, what's on today?”", user=True, pop=w("talk to me", c))
        + bubble(stream, pop=t0)
        + f'<div data-pop="{t0 + 0.3:.2f}" style="display: flex; align-items: center; gap: 8px; {MONO}; font-size: 11px; color: {SKY}">'
          f'<span id="speakDot" style="width: 7px; height: 7px; border-radius: 50%; background: {SKY}"></span>speaking while she writes</div>',
        pop=c + 0.1)

    c = cue["screen"]
    L["screen"] = sparkles(5) + card(
        label("SCREEN · TRANSLATE  Ctrl+Alt+Shift+J")
        + f'<div style="position: relative; height: 128px; border-radius: 10px; overflow: hidden; border: 1px solid {BORDER}; '
          f'background: linear-gradient(180deg, #2a2f6b, #1b2150 60%, #3b3478)">'
          f'<svg width="100%" height="128" viewBox="0 0 440 128" preserveAspectRatio="none" aria-hidden="true">'
          f'<path d="M0 90 L70 60 L130 82 L210 48 L300 80 L370 62 L440 76 L440 128 L0 128 Z" fill="#4c4590"/><circle cx="360" cy="30" r="13" fill="{SKY}" opacity="0.45"/></svg>'
          f'<div style="position: absolute; left: 12px; right: 12px; bottom: 10px; background: rgba(8,10,30,0.85); border: 1px solid rgba(255,255,255,0.25); '
          f'border-radius: 6px; padding: 8px 10px; font-family: \'Noto Sans JP\', sans-serif; font-size: 14px; color: #fff">'
          f'<span style="color: {SKY}">リナ：</span>この先の洞窟、気をつけてね！</div>'
          f'<div data-pop="{w("translate", c):.2f}" style="position: absolute; left: 12px; right: 12px; bottom: 10px; background: rgba(22,27,64,0.96); '
          f'border: 1.5px solid {ACCENT}; border-radius: 6px; padding: 8px 10px; font-size: 14px; color: {INK}; box-shadow: 0 0 18px rgba({SKY_RGB},0.45)">'
          f'<span style="color: {SKY}">Rina:</span> Be careful in the cave up ahead!</div></div>'
        + bubble("That's Japanese. Translated it for you!", pop=w("for you", w("translate", c)) + 0.2),
        pop=c + 0.1)

    c = cue["web"]
    srcs = [("wiki.ffxiv", "Patch notes 7.4"), ("reddit.com", "Best healer builds"), ("lodestone", "Maintenance times")]
    tb = w("browse the web", c)
    L["web"] = sparkles(6) + card(
        label("DEEP RESEARCH · her own browser")
        + "".join(row(str(i + 1), d, tb + 0.45 * i, s) for i, (d, s) in enumerate(srcs))
        + f'<div data-pop="{w("proper report", c):.2f}" style="{SHAPE}; box-shadow: none; border-radius: 10px; padding: 9px 12px; font-size: 13px; line-height: 1.5; color: {INK}">'
          f'Patch 7.4 lands Tuesday; servers down 2–6am.'
        + "".join(f'<span data-pop="{w("sources included", c) + 0.15 * i:.2f}" style="display: inline-block; margin-left: 5px; {MONO}; font-size: 10px; '
                  f'color: {GROUND}; background: {SKY}; border-radius: 4px; padding: 0 5px">{i + 1}</span>' for i in range(3))
        + '</div>',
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
        + f'<div style="display: flex; gap: 10px"><div id="approve" style="border-radius: 18px; padding: 8px 20px; background: {ACCENT}; color: {GROUND}; font: 600 13px Geist, system-ui, sans-serif">Approve</div>'
        + f'<div style="border: 1.5px solid {BORDER}; border-radius: 18px; padding: 8px 20px; color: {MUTED}; font: 13px Geist, system-ui, sans-serif">Reject</div></div>',
        pop=c + 0.1)

    c = cue["game"]
    game = ('<svg width="100%" height="96" viewBox="0 0 200 96" preserveAspectRatio="xMidYMid slice" aria-hidden="true">'
            '<rect width="200" height="96" fill="#1b2150"/><circle cx="150" cy="28" r="14" fill="#a3d2fa" opacity="0.5"/>'
            '<path d="M0 68 L40 38 L70 60 L110 30 L150 62 L200 48 L200 96 L0 96 Z" fill="#766dbe"/></svg>')
    L["game"] = sparkles(9) + at(
        f"{CARD}; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px",
        f'<div data-pop="{c + 0.1:.2f}" style="{SHAPE}; border-radius: 16px; overflow: hidden; display: flex; flex-direction: column">{game}'
        f'<div style="padding: 10px 12px"><div style="font-size: 13.5px; font-weight: 500; color: {INK}">Game detected</div>'
        f'<div data-pop="{w("quiet", c):.2f}" style="font-size: 12px; color: {MUTED}">she goes quiet, frees your GPU</div></div></div>'
        f'<div data-pop="{w("stuck", c):.2f}" style="{SHAPE}; border-radius: 16px; padding: 12px; display: flex; flex-direction: column; gap: 8px">'
        f'<div style="{MONO}; font-size: 10.5px; letter-spacing: 0.1em; color: {ACCENT}">GAME WIKI</div>'
        f'<div style="font-size: 13.5px; color: {INK}">“How do I beat the Ice Golem?”</div>'
        f'<div data-pop="{w("check the wiki", c):.2f}" style="font-size: 12.5px; line-height: 1.45; color: {INK}; background: {MANA_BUBBLE}; border: 1px solid {BORDER}; '
        f'border-radius: 10px; padding: 8px 10px">Weak to fire. Dodge left when it raises both arms!</div></div>')

    c = cue["everything"]
    nodes = ["Phone", "Discord", "Telegram", "Obsidian", "Mail", "Calendar", "Web Access", "Browser", "Documents", "Reminders",
             "MCP", "Image Gen", "Stock Market", "FFXIV Market", "Job Search", "Video Watch"]
    hot = {"Phone": w("phone", c), "Discord": w("discord", c), "Telegram": w("telegram", c)}
    cx, cy = 235, 150
    pts = [(n, cx + (95 if i % 2 else 190) * math.cos(-math.pi / 2 + 2 * math.pi * i / len(nodes)),
            cy + (58 if i % 2 else 112) * math.sin(-math.pi / 2 + 2 * math.pi * i / len(nodes))) for i, n in enumerate(nodes)]
    rest = w("pretty much everywhere", c)
    when = {n: hot.get(n, rest + 0.06 * i) for i, (n, _, _) in enumerate(pts)}
    svg = "".join(f'<g data-fade="{when[n]:.2f}"><line x1="{cx}" y1="{cy}" x2="{x:.0f}" y2="{y:.0f}" stroke="{ACCENT}" stroke-width="0.8" opacity="0.3"/>'
                  f'<circle cx="{x:.0f}" cy="{y:.0f}" r="2.6" fill="{SKY if n in hot else ACCENT}"/></g>' for n, x, y in pts)
    labels = "".join(at(f"left: {x:.0f}px; top: {y + 5:.0f}px; transform: translateX(-50%); font-size: {13 if n in hot else 11}px; "
                        f"font-weight: {600 if n in hot else 400}; color: {INK if n in hot else MUTED}; white-space: nowrap", n, pop=round(when[n], 2))
                     for n, x, y in pts)
    L["everything"] = sparkles(10) + at("left: 300px; top: 70px; width: 470px; height: 310px",
                                        f'<svg width="470" height="310" viewBox="0 0 470 310" aria-hidden="true" style="position: absolute; inset: 0">{svg}</svg>'
                                        + labels + at(f"left: {cx - 18}px; top: {cy - 38}px", crystal(76), pop=c + 0.05))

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
    L["promise"] = sparkles(13) + card(
        f'<svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="{ACCENT}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
        f'<path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z"/><path d="M9 12l2 2 4-4"/></svg>'
        f'<div data-pop="{w("everything stays", c):.2f}" style="{DISPLAY}; font-size: 30px; font-weight: 500; line-height: 1.15; color: {INK}">Runs on your PC.</div>'
        f'<div data-pop="{w("always", c):.2f}" style="font-size: 14px; color: {MUTED}">Nothing leaves it unless you say so. Export or delete your data anytime.</div>',
        pop=c + 0.1)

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


def snap(t, beat, tol):
    b = round(t / beat) * beat
    return b if abs(b - t) <= tol else t


def main():
    tl = json.loads((HERE / "timeline.json").read_text(encoding="utf-8"))
    w = Words(HERE / tl["words"])
    narration = HERE / tl["narration"]
    total = librosa.get_duration(path=narration) + tl["tail"]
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

    events = [{"t": round(st, 3), "pose": s["pose"]} for s, st in zip(tl["screens"], starts)]
    events.append({"t": 0.85, "pose": "greeting"})  # eyes open as the reveal flash clears
    events += [{"t": round(w(e["at"]), 3), "pose": e["pose"]} for e in tl["events"]]
    events.sort(key=lambda e: e["t"])

    segs = json.loads((HERE / tl["segments"]).read_text(encoding="utf-8"))["transcription"]
    lines_out = [{"start": x["offsets"]["from"] / 1000, "end": x["offsets"]["to"] / 1000,
                  "text": tl["subtitles"].get(x["text"].strip(), x["text"].strip())} for x in segs if x["text"].strip()]

    y, sr = librosa.load(narration, sr=22050, mono=True)
    hop = sr // FPS
    rms = librosa.feature.rms(y=y, frame_length=hop * 2, hop_length=hop, center=True)[0]
    rms = rms / (np.percentile(rms, 98) + 1e-9)
    mouth = np.zeros(int(math.ceil(total * FPS)) + 1)
    m = np.clip((rms - 0.08) / 0.92, 0, 1) ** 0.6
    mouth[:len(m)] = m[:len(mouth)]

    OUT.mkdir(exist_ok=True)
    (OUT / "data.json").write_text(json.dumps({
        "fps": FPS, "duration": round(total, 3), "screens": screens_out, "lines": lines_out, "events": events,
        "cues": {"yes": w("say yes"), "speakFrom": w("talk back"), "speakTo": w("thinking") + 0.6},
        "mouth": [round(float(v), 3) for v in mouth],
    }, ensure_ascii=False), encoding="utf-8")

    layers = "\n".join(f'<div class="layer" id="L-{k}" data-key="{k}">{html}</div>' for k, html in screens(w, cue).items())
    (OUT / "index.html").write_text(PAGE.format(GROUND=GROUND, INK=INK, layers=layers), encoding="utf-8")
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
#sub {{ position: absolute; left: 50%; bottom: 14px; translate: -50% 0; text-align: center; font-size: 17px; font-weight: 500;
       line-height: 1.35; color: {INK}; background: rgba(13,17,49,0.8); padding: 6px 14px; border-radius: 8px; opacity: 0; width: max-content; max-width: 440px; }}
</style>
</head>
<body>
<div class="stage" id="stage" style="background: {GROUND}">
{layers}
</div>
<canvas id="avatar" width="1920" height="1080"></canvas>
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
