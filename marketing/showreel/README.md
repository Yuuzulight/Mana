# Mana product showreel

## Debut video (current): v2, Mana 1.0

A ~95s VTuber-debut-style launch video for Mana 1.0, 1920x1080/60fps
(`debut_final.mp4`). The avatar is the DeepSeek-chan (大肥鱼) Live2D model
(art 神宫凉子, Live2D 霓虹猫_NeonNeko), loaded from the main checkout's
`windows-native-launcher/assets/avatar/model/deepseek-chan/` and never copied
here. Its README asks creators to get the author's OK before using it for
product promotion, and to credit the creators when sharing: "DeepSeek-chan --
illustration & PSD layer separation: Kamiya Ryoko (神宫凉子); Live2D rigging:
霓虹猫_NeonNeko". The model files and PSD must never be re-uploaded or resold.
The author's listing is on
[VGen](https://vgen.co/KAMIYA/product/deepseek-chan-deepseek-free-live2d-model-layered-psd-psd/1c55a71a-2747-4616-819d-2dc0a934089d),
which offers a free Commercial: Content licence; I'm also getting her OK for
the debut video.

The narration is one continuous Fish Audio take (`audio/narration/v2.mp3`),
script in `debut-v2-script.md`. Everything is
timed to that take: whisper word timestamps (`v2-words.json`) put each screen
on its cue phrase and each pop-in, expression and button press on its word
(`timeline.json`). The take starts one bar in (`intro`), after the crystal
burst and her white-silhouette materialise. A new take needs only a new whisper pass (see
`build_debut.py`'s docstring), then:

```powershell
npm install                        # once: pixi.js + pixi-live2d-display, pinned
npm run fetch-live2d-core          # once: Live2D's Cubism Core web runtime -> vendor/
python mix_narration.py            # music bed ducked under the take -> audio/narration-mix.wav
python build_debut.py              # debut/index.html + debut/data.json
python render_debut.py --stills    # one still per screen -> debut_stills/
python render_debut.py --stills --at 3.0,11.7   # stills at given seconds
python render_debut.py             # ~6 min -> debut_final.mp4
```

(run `build_debut.py` before `mix_narration.py` on a new take: the mix reads its duration)

Her acting lives in `timeline.json`: `events` set an expression on a word (the
pose names are defined in `debut/engine.js`), `gestures` play the model's own
arm animations (raised finger, hand on chest) between two phrases, and `nods`
dip her head on a word. `ParamMouthForm` is what actually curves this model's
mouth; its VBridger `MouthSmile_*` inputs barely show.

- `serve.py` serves this folder, including its own Live2D libraries, plus
  the avatar model from the main checkout's
  `windows-native-launcher/assets/avatar/model/` (override the checkout with
  `MANA_ROOT`). The Cubism Core is proprietary, so it's fetched into
  `vendor/` rather than committed. It also serves a patched
  pixi-live2d-display renderer that adds Cubism 5 multiply/screen colours,
  which 23 of DeepSeek-chan's meshes use (without them her nose draws as a
  black box).
- "Otsumana" is in kana in the script so it's said the Japanese way.

v1 (September, Hiyori Pro, per-line Fish Speech S1-mini clips) is in git history
at `0f0865a1`.

## Original 23-beat abstract reel

A ~46s looping showreel: one morphing rounded shape, 23 story-beats synced to
the real detected beat grid of the audio track, no cuts, no cursor. Covers
Mana's full feature set -- plugins, add-ons, settings and hotkeys are shown
as clustered chip grids rather than one beat each.

## Pipeline

```powershell
pip install librosa soundfile playwright
python -m playwright install chromium

python analyze_beats.py audio/im-fine.mp3   # confirms the real tempo/beat grid
python trim_audio.py                        # trims the ~8s ambient lead-in to the real downbeat
python render_stills.py                     # 23 preflight stills, one per beat -- check before the full render
python render_full.py                       # ~13min: ~11,000 subframes (4 per output frame @ 60fps)
./composite.sh                               # ffmpeg: tmix motion blur, mux audio, -> showreel_final.mp4
```

## Track

**"I'm Fine" by Michael Ramir C.** — [Mixkit](https://mixkit.co/free-stock-music/mood/confident/),
free for commercial use, no attribution required. Detected tempo: 120.19 BPM
(target was "around 120"). The file has an ~8s ambient intro before its
confident beat pattern locks in at 8.022s -- `trim_audio.py` uses that
detected downbeat as the video's own t=0 rather than stretching the loop to
include the dead air.

## Timing

`BAR_DUR = 1.9969` (seconds per bar, from the real detected grid), 23 bars,
loop point `LOOP_T = BAR_DUR * 23 = 45.9287s` (hardcoded in `trim_audio.py`,
`render_stills.py`, `render_full.py` and `composite.sh` too -- keep all five
in sync). One bar = one story-beat, not
one musical beat (a bar's 4 real beats all land inside a single scene).

`showreel.html`'s `seek(t)` is a pure function -- a damped-spring engine
(closed-form step responses, no simulation state) drives every shape,
camera, and layer-opacity value from keyframe events, so it's safe to
evaluate at any `t` in any order. `LOOP_XFADE = 0.6s` gives the final
resolve->idle crossfade enough settle time to land within floating-point
noise of frame 0 -- the ordinary mid-video crossfades use a tighter 0.2s
since they don't need to hit an exact target, just read as a natural swap.

## Known-good vs. rough edges

Confirmed via `render_stills.py` + direct DOM/CTM inspection (not just
eyeballing): shape geometry, all layer opacities, and the loop-closing
frame match frame 0 to floating-point precision. Beat order lives in the
`order` array; layer windows derive from it automatically, but the bespoke
beats' custom `seek()` timing uses `barStart(i)` with the 0-based `order`
index -- an off-by-one there (1-based bar numbers) once blanked five beats. One real bug was caught
and fixed this way -- a chip-scale transform composed as
`translate(c)·scale(s)·translate(-c)` collapsed to a no-op identity
whenever `s === 1`, clipping the 4th plugin chip out of view for the whole
plugins beat; fixed to `translate(c)·scale(s)` since that chip's own
geometry is drawn at local-origin, not at the pivot point.
