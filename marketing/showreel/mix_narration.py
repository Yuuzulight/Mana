"""Mixes Mana's narration take over the music, ducking the music under her
voice. polish() is kept for S1-mini takes (--ab), which need it; the v2 take
from Fish Audio doesn't.
Run: python mix_narration.py            ->  audio/narration-mix.wav
     python mix_narration.py --ab KEY   ->  audio/polish-ab.wav (raw, then polished)
"""

import json
import pathlib
import sys

import librosa
import numpy as np
import soundfile as sf
from scipy.signal import butter, fftconvolve, lfilter, sosfilt

HERE = pathlib.Path(__file__).parent
SR = 44100
DOWNBEAT_SEC = 8.022  # same trim point as trim_audio.py
MIN_GAP = 0.2  # seconds of silence required between consecutive lines


def db(x):
    return 10 ** (x / 20)


def moving_avg(x, n):
    """Centered moving average in O(len(x)) via a running sum."""
    c = np.cumsum(np.concatenate([np.zeros(n // 2 + 1), x, np.zeros(n - n // 2)]))
    return (c[n:n + len(x)] - c[:len(x)]) / n


def peaking(x, f, q, gain_db):
    """RBJ-cookbook peaking EQ."""
    a, w = db(gain_db / 2), 2 * np.pi * f / SR
    al = np.sin(w) / (2 * q)
    b = [1 + al * a, -2 * np.cos(w), 1 - al * a]
    return lfilter(b, [1 + al / a, -2 * np.cos(w), 1 - al / a], x)


def high_shelf(x, f, gain_db, s=0.8):
    """RBJ-cookbook high shelf."""
    a, w = db(gain_db / 2), 2 * np.pi * f / SR
    al = np.sin(w) / 2 * np.sqrt((a + 1 / a) * (1 / s - 1) + 2)
    c, r = np.cos(w), 2 * np.sqrt(a) * al
    b = [a * ((a + 1) + (a - 1) * c + r), -2 * a * ((a - 1) + (a + 1) * c), a * ((a + 1) + (a - 1) * c - r)]
    return lfilter(b, [(a + 1) - (a - 1) * c + r, 2 * ((a - 1) - (a + 1) * c), (a + 1) - (a - 1) * c - r], x)


def polish(x):
    """Softens S1-mini's codec edge: its metallic ringing sits around 2-6kHz and
    its aliasing up top. Cut those, then a short, dark room reverb smears what's
    left so the voice reads as recorded rather than synthesized. It can only
    soften the codec's sound, not remove it."""
    y = sosfilt(butter(2, 90, "highpass", fs=SR, output="sos"), x)
    y = peaking(y, 3000, 1.0, -3)
    y = peaking(y, 5500, 2.0, -2)
    y = high_shelf(y, 8000, -6)
    y = sosfilt(butter(4, 13000, "lowpass", fs=SR, output="sos"), y)
    # room: 15ms pre-delay, ~0.6s RT60, darkened decaying noise
    rng = np.random.default_rng(0)
    t = np.arange(int(0.6 * SR)) / SR
    ir = sosfilt(butter(2, 5000, "lowpass", fs=SR, output="sos"), rng.standard_normal(len(t))) * np.exp(-t / 0.09)
    ir = np.concatenate([np.zeros(int(0.015 * SR)), ir / np.sqrt((ir ** 2).sum())])
    wet = fftconvolve(y, ir)[:len(y)]
    return y + wet * db(-14)


def main():
    """v2: one continuous narration take (timeline.json "narration"), music bed under it,
    long enough to cover the video (build_debut.py's data.json duration)."""
    tl = json.loads((HERE / "timeline.json").read_text(encoding="utf-8"))
    total = json.loads((HERE / "debut" / "data.json").read_text(encoding="utf-8"))["duration"]
    voice, _ = librosa.load(HERE / tl["narration"], sr=SR, mono=True)
    intro = int(tl.get("intro", 0.0) * SR)  # music-only opening while the crystal charges
    voice = np.concatenate([np.zeros(intro), voice, np.zeros(int(total * SR) + SR)])[:int(total * SR)]
    voice = sosfilt(butter(2, 80, "highpass", fs=SR, output="sos"), voice)  # Fish Audio's take is clean: no polish(), just rumble out
    # set loudness, not peak
    speech = np.abs(voice) > 0.01 * np.abs(voice).max()
    voice *= db(-16) / (np.sqrt((voice[speech] ** 2).mean()) + 1e-9)
    music, _ = librosa.load(HERE / "audio" / "im-fine.mp3", sr=SR, mono=True, offset=DOWNBEAT_SEC, duration=total)
    music = np.concatenate([music, np.zeros(len(voice))])[:len(voice)] / (np.abs(music).max() + 1e-9)
    # sidechain duck: -10dB bed, -19dB under her voice, with a smoothed envelope
    active = moving_avg((np.abs(voice) > 0.01).astype(float), int(0.25 * SR)) > 0
    env = moving_avg(active.astype(float), int(0.12 * SR))
    gain = db(-10) * (1 - env) + db(-19) * env
    if intro:  # the bed opens 4dB hotter, easing down just before her first word
        gain[:intro] *= np.interp(np.arange(intro), [0, intro - 0.4 * SR, intro], [db(4), db(4), 1])
    fade = np.ones_like(music)
    n = int(1.5 * SR)
    fade[-n:] = np.linspace(1, 0, n)  # music fades out under the end card
    mix = voice + music * gain * fade
    mix /= max(1.0, np.abs(mix).max() / db(-1))
    out = HERE / "audio" / "narration-mix.wav"
    sf.write(out, mix, SR)
    print(f"{total:.2f}s -> {out}")


def ab(key):
    clip, _ = librosa.load(HERE / "audio" / "narration" / f"{key}.wav", sr=SR, mono=True)
    raw = clip / (np.abs(clip).max() + 1e-9) * db(-3)
    pol = polish(raw)
    pol *= db(-3) / (np.abs(pol).max() + 1e-9)
    out = HERE / "audio" / "polish-ab.wav"
    sf.write(out, np.concatenate([raw, np.zeros(int(0.8 * SR)), pol]), SR)
    print(f"raw then polished -> {out}")


if __name__ == "__main__":
    ab(sys.argv[2]) if sys.argv[1:2] == ["--ab"] else main()
