"""Syllables + f0 -> notes (pitch, melisma splits, octave cleanup, key snap, golden notes)."""
from __future__ import annotations

from dataclasses import dataclass
from typing import Optional

import numpy as np

from .f0 import F0Track

MIN_NOTE = 0.08
_MAJOR = np.array([6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88])
_MINOR = np.array([6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17])
_NAMES = ["C", "C#", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B"]
_MAJOR_SCALE = {0, 2, 4, 5, 7, 9, 11}
_MINOR_SCALE = {0, 2, 3, 5, 7, 8, 10}


@dataclass
class NoteOut:
    start: float
    end: float
    midi: Optional[float]
    text: str
    line: int
    kind: str = "normal"
    confidence: float = 1.0
    word_end: bool = False
    continuation: bool = False
    stability: float = 9.0  # std of midi over the note (semitones)

    @property
    def pitch(self) -> int:
        return int(round(self.midi if self.midi is not None else 60))


def _split_plateaus(m: np.ndarray, hop: float, max_parts: int = 4) -> list[int]:
    """Indices splitting a midi contour into stable plateaus differing by >= 1.5 st (each >= 120 ms)."""
    min_len = int(round(0.12 / hop))
    v = ~np.isnan(m)
    if v.sum() < 2 * min_len:
        return []
    filled = m.copy()
    idx = np.where(v)[0]
    filled[~v] = np.interp(np.where(~v)[0], idx, m[idx])

    def best_split(a: int, b: int):
        best, bi = 1.5, None
        for i in range(a + min_len, b - min_len + 1):
            d = abs(np.median(filled[i:b]) - np.median(filled[a:i]))
            if d > best:
                best, bi = d, i
        return bi

    cuts: list[int] = []
    segs = [(0, len(m))]
    while segs and len(cuts) + 1 < max_parts:
        a, b = segs.pop(0)
        i = best_split(a, b)
        if i is not None:
            cuts.append(i)
            segs += [(a, i), (i, b)]
    return sorted(cuts)


def estimate_key(notes: list[NoteOut]) -> tuple[Optional[int], Optional[str]]:
    hist = np.zeros(12)
    for n in notes:
        if n.midi is not None:
            hist[int(round(n.midi)) % 12] += n.end - n.start
    if hist.sum() <= 0:
        return None, None
    best = (-2.0, 0, "major")
    for tonic in range(12):
        for mode, prof in (("major", _MAJOR), ("minor", _MINOR)):
            r = np.corrcoef(hist, np.roll(prof, tonic))[0, 1]
            if r > best[0]:
                best = (r, tonic, mode)
    _, tonic, mode = best
    return (tonic if mode == "major" else tonic + 12), f"{_NAMES[tonic]} {mode}"


def build_notes(syllables, f0: F0Track, key_snap: bool = True, golden_ratio: float = 0.12) -> tuple[list[NoteOut], Optional[str]]:
    midi = f0.midi()
    hop = f0.hop
    notes: list[NoteOut] = []
    for s in syllables:
        sl = f0.frames(s.start, s.end)
        m = midi[sl]
        cuts = _split_plateaus(m, hop) if len(m) else []
        bounds = [0] + cuts + [len(m)]
        for k in range(len(bounds) - 1):
            part = m[bounds[k]:bounds[k + 1]]
            vals = part[~np.isnan(part)]
            st = s.start + bounds[k] * hop if k > 0 else s.start
            en = s.start + bounds[k + 1] * hop if k < len(bounds) - 2 else s.end
            med = float(np.median(vals)) if len(vals) >= max(2, 0.25 * len(part)) else None
            notes.append(NoteOut(st, en, med, s.text if k == 0 else "~", s.line, confidence=s.confidence,
                                 word_end=s.word_end and k == len(bounds) - 2, continuation=k > 0,
                                 stability=float(np.std(vals)) if len(vals) >= 2 else 9.0))
            if k > 0:  # word_end moves to the last continuation
                notes[-2].word_end = False
    _fill_unvoiced(notes)
    _octave_cleanup(notes)
    key_pc, key_name = estimate_key(notes)
    for n in notes:
        if n.midi is None:
            continue
        r = round(n.midi)
        if key_snap and key_pc is not None:
            tonic = key_pc % 12
            scale = _MAJOR_SCALE if key_pc < 12 else _MINOR_SCALE
            frac = n.midi - np.floor(n.midi)
            if (r - tonic) % 12 not in scale and 0.25 < frac < 0.75:
                other = int(np.floor(n.midi)) if r != int(np.floor(n.midi)) else int(np.ceil(n.midi))
                if (other - tonic) % 12 in scale:
                    r = other
        n.midi = float(r)
    notes = _merge_short(notes)
    _golden(notes, golden_ratio)
    return notes, key_name


def _fill_unvoiced(notes: list[NoteOut]) -> None:
    voiced = [n.midi for n in notes if n.midi is not None]
    glob = float(np.median(voiced)) if voiced else 60.0
    for i, n in enumerate(notes):
        if n.midi is not None:
            continue
        prev = next((notes[j] for j in range(i - 1, -1, -1) if notes[j].midi is not None and notes[j].line == n.line), None)
        nxt = next((notes[j] for j in range(i + 1, len(notes)) if notes[j].midi is not None and notes[j].line == n.line), None)
        src = prev or nxt
        n.midi = src.midi if src else glob
        n.confidence = min(n.confidence, 0.3)
        n.stability = 9.0


def _octave_cleanup(notes: list[NoteOut]) -> None:
    vals = np.array([n.midi for n in notes], float)
    for i, n in enumerate(notes):
        lo, hi = max(0, i - 4), min(len(notes), i + 5)
        ref = np.median(np.concatenate([vals[lo:i], vals[i + 1:hi]])) if hi - lo > 1 else vals[i]
        d = n.midi - ref
        if d >= 9.5 and abs(d - 12) < 4:
            n.midi -= 12
        elif d <= -9.5 and abs(d + 12) < 4:
            n.midi += 12


def _merge_short(notes: list[NoteOut]) -> list[NoteOut]:
    out: list[NoteOut] = []
    for n in notes:
        if out and n.continuation and (n.end - n.start < MIN_NOTE or n.midi == out[-1].midi) and out[-1].line == n.line:
            out[-1].end = n.end
            out[-1].word_end = n.word_end
            continue
        out.append(n)
    # short syllable notes followed by their own continuation: absorb the continuation
    res: list[NoteOut] = []
    i = 0
    while i < len(out):
        n = out[i]
        if n.end - n.start < MIN_NOTE and i + 1 < len(out) and out[i + 1].continuation:
            nx = out[i + 1]
            n.end, n.midi, n.word_end = nx.end, nx.midi, nx.word_end
            i += 2
            res.append(n)
            continue
        res.append(n)
        i += 1
    return res


def _golden(notes: list[NoteOut], ratio: float) -> None:
    if not notes:
        return
    cand = [(n.end - n.start) / (0.2 + n.stability) for n in notes]
    order = sorted(range(len(notes)), key=lambda i: -cand[i])
    want = max(1, int(round(ratio * len(notes)))) if len(notes) >= 8 else 0
    picked = 0
    for i in order:
        if picked >= want:
            break
        n = notes[i]
        if n.end - n.start >= 0.35 and n.stability < 0.6 and n.confidence >= 0.3:
            n.kind = "golden"
            picked += 1
