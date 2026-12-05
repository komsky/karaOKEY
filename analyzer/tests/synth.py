"""Synthesise a sung-like test song (harmonic tones with vibrato, per-syllable notes, pauses between lines)."""
from __future__ import annotations

import numpy as np

SR = 44100

LYRICS = """[Verse 1]
Hello my friend tonight
We sing (ooh yeah) together

[Chorus]
Shining light forever
Never let it go
"""

# (syllable, midi, seconds) per line; mirrors pyphen/rule splits of the words above
MELODY = [
    [("Hel", 62, .30), ("lo", 64, .30), ("my", 65, .35), ("friend", 67, .60), ("to", 65, .30), ("night", 64, .80)],
    [("We", 62, .35), ("sing", 64, .55), ("to", 65, .30), ("geth", 67, .30), ("er", 69, .80)],
    [("Shin", 69, .40), ("ing", 67, .30), ("light", 65, .70), ("for", 64, .30), ("ev", 65, .30), ("er", 67, .80)],
    [("Nev", 67, .35), ("er", 65, .35), ("let", 64, .40), ("it", 62, .35), ("go", 60, 1.2)],
]


def synth(lead_in: float = 1.5, line_gap: float = 0.9, seed: int = 0):
    rng = np.random.default_rng(seed)
    t = lead_in
    chunks = []
    truth = []  # (line, syllable, midi, start, end)
    cur = 0.0

    def silence(d):
        return np.zeros(int(round(d * SR)), np.float32)

    chunks.append(silence(lead_in))
    for li, line in enumerate(MELODY):
        for k, (syl, midi, dur) in enumerate(line):
            n = int(round(dur * SR))
            tt = np.arange(n) / SR
            f = 440.0 * 2 ** ((midi - 69) / 12) * (1 + 0.006 * np.sin(2 * np.pi * 5.5 * tt))
            ph = 2 * np.pi * np.cumsum(f) / SR
            x = sum((0.6 / h) * np.sin(h * ph) for h in range(1, 7))
            env = np.minimum(1, np.minimum(tt / 0.03, (dur - tt) / 0.04))
            x = (x * env * 0.5).astype(np.float32)
            x += rng.normal(0, 0.002, n).astype(np.float32)
            chunks.append(x)
            truth.append((li, syl, midi, t, t + dur))
            t += dur
            gap = 0.06
            chunks.append(silence(gap))
            t += gap
        chunks.append(silence(line_gap))
        t += line_gap
    chunks.append(silence(1.0))
    return np.concatenate(chunks), truth


def write(path, audio):
    import soundfile as sf

    sf.write(str(path), np.stack([audio, audio], 1), SR, subtype="PCM_16")
