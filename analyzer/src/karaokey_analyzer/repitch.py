"""Re-derive note pitches of a (possibly edited) song.txt from analysis.json f0, keeping timing."""
from __future__ import annotations

from pathlib import Path
from typing import Optional

import numpy as np

from .util import read_json


def repitch(song_dir: str | Path, lines: Optional[list[int]] = None) -> dict:
    d = Path(song_dir)
    txt_path = d / "song.txt"
    if not txt_path.exists():
        cands = sorted(d.glob("*.txt"))
        if not cands:
            raise RuntimeError(f"no song.txt in {d}")
        txt_path = cands[0]
    analysis = read_json(d / "analysis.json")
    hop = float(analysis["f0"]["hopSec"])
    hz = np.asarray(analysis["f0"]["hz"], float)
    midi = np.where(hz > 0, 69 + 12 * np.log2(np.where(hz > 0, hz, 1) / 440.0), np.nan)

    def pitch_at(t0: float, t1: float, old: int):
        a, b = max(0, int(round(t0 / hop))), min(len(midi), int(round(t1 / hop)))
        seg = midi[a:b]
        seg = seg[~np.isnan(seg)]
        if len(seg) < 2:
            return None
        m = float(np.median(seg))
        # keep the octave closest to the chart's current pitch (respects manual octave fixes)
        m = m + 12 * round((old - m) / 12)
        return m

    from .ultrastar import repitch_text

    raw = txt_path.read_bytes()
    try:
        text = raw.decode("utf-8-sig")
        enc = "utf-8"
    except UnicodeDecodeError:
        text = raw.decode("cp1252")
        enc = "cp1252"
    new, changed = repitch_text(text, pitch_at, set(lines) if lines else None)
    txt_path.write_text(new, encoding=enc, newline="\n")
    return {"ok": True, "changed": changed}
