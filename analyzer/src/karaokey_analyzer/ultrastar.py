"""UltraStar 1.2.0 writer (+ minimal reader for repitch)."""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Optional

BPM = 500.0  # one UltraStar beat = 60 / (BPM * 4) = 30 ms
BEAT_SEC = 60.0 / (BPM * 4)
_KIND = {"normal": ":", "golden": "*", "freestyle": "F", "rap": "R", "rapGolden": "G"}


@dataclass
class ChartHeader:
    title: str
    artist: str
    language: Optional[str] = None
    genre: Optional[str] = None
    year: Optional[str] = None
    audio: Optional[str] = None
    vocals: Optional[str] = None
    instrumental: Optional[str] = None
    cover: Optional[str] = None
    preview_start: Optional[float] = None
    creator: str = "KaraOKEY"
    extra: dict = field(default_factory=dict)


def _clean(s: str) -> str:
    return re.sub(r"[\r\n]+", " ", s or "").strip()


def write_song_txt(header: ChartHeader, notes, bpm: float = BPM, tracks: Optional[list[tuple[int, ...]]] = None,
                   track_names: Optional[list[str]] = None) -> tuple[str, float]:
    """notes: NoteOut list (start/end/midi/text/line/kind/word_end). Returns (text, gap_ms).

    `tracks` (one tuple per lyric line, e.g. from `Lyrics.line_tracks()`) makes a duet when any line goes to
    track 1: P1/P2 blocks with `#P1`/`#P2` singer names; lines sung by both appear in both blocks."""
    beat_sec = 60.0 / (bpm * 4)
    gap_ms = round(notes[0].start * 1000.0) if notes else 0
    h = header
    duet = bool(tracks) and any(1 in t for t in tracks)
    lines = ["#VERSION:1.2.0", f"#TITLE:{_clean(h.title)}", f"#ARTIST:{_clean(h.artist)}"]
    if h.language:
        lines.append(f"#LANGUAGE:{_clean(h.language)}")
    if h.genre:
        lines.append(f"#GENRE:{_clean(h.genre)}")
    if h.year:
        lines.append(f"#YEAR:{_clean(h.year)}")
    lines.append(f"#CREATOR:{h.creator}")
    if h.audio:
        lines.append(f"#MP3:{h.audio}")
        lines.append(f"#AUDIO:{h.audio}")
    if h.vocals:
        lines.append(f"#VOCALS:{h.vocals}")
    if h.instrumental:
        lines.append(f"#INSTRUMENTAL:{h.instrumental}")
    if h.cover:
        lines.append(f"#COVER:{h.cover}")
    if h.preview_start is not None:
        lines.append(f"#PREVIEWSTART:{h.preview_start:.3f}")
    for k, v in h.extra.items():
        lines.append(f"#{k.upper()}:{_clean(str(v))}")
    if duet:
        names = list(track_names or []) + ["P1", "P2"][len(track_names or []):]
        lines.append(f"#P1:{_clean(names[0]) or 'P1'}")
        lines.append(f"#P2:{_clean(names[1]) or 'P2'}")
    lines.append(f"#BPM:{bpm:g}")
    lines.append(f"#GAP:{gap_ms}")
    if not duet:
        lines += _body(notes, gap_ms, beat_sec)
    else:
        for t in (0, 1):
            sel = [n for n in notes if n.line < len(tracks) and t in tracks[n.line]]
            lines.append(f"P{t + 1}")
            lines += _body(sel, gap_ms, beat_sec)
    lines.append("E")
    return "\n".join(lines) + "\n", float(gap_ms)


def _body(notes, gap_ms: float, beat_sec: float) -> list[str]:
    lines: list[str] = []
    prev_end = 0
    prev_line = None
    for i, n in enumerate(notes):
        beat = int(round((n.start * 1000.0 - gap_ms) / 1000.0 / beat_sec))
        end_beat = int(round((n.end * 1000.0 - gap_ms) / 1000.0 / beat_sec))
        if prev_line is not None and n.line != prev_line:
            lines.append(f"- {prev_end}")
        beat = max(beat, prev_end)
        length = max(1, end_beat - beat)
        text = n.text
        nxt = notes[i + 1] if i + 1 < len(notes) else None
        if n.word_end and nxt is not None and nxt.line == n.line and text != "~":
            text = text + " "
        elif n.word_end and nxt is not None and nxt.line == n.line and text == "~":
            text = "~ "
        lines.append(f"{_KIND.get(n.kind, ':')} {beat} {length} {n.pitch - 60} {text}")
        prev_end = beat + length
        prev_line = n.line
    return lines


_NOTE_RE = re.compile(r"^([:*FRG])\s+(-?\d+)\s+(\d+)\s+(-?\d+)(?: (.*))?$")


def header_value(text: str, key: str) -> Optional[str]:
    m = re.search(r"^#" + key + r":(.*)$", text, re.M | re.I)
    return m.group(1).strip() if m else None


def repitch_text(text: str, pitch_at, lines_sel: Optional[set[int]] = None) -> tuple[str, int]:
    """Rewrite pitches of note rows; pitch_at(start_sec, end_sec, old_midi) -> midi|None. Returns (text, changed)."""
    bpm = float((header_value(text, "BPM") or "500").replace(",", "."))
    gap = float((header_value(text, "GAP") or "0").replace(",", "."))
    beat_sec = 60.0 / (bpm * 4)
    out = []
    line_idx = 0
    changed = 0
    in_p2 = False
    rows = text.splitlines()
    for row in rows:
        s = row.rstrip("\r")
        if s.startswith("P") and s.strip() in ("P2", "P 2"):
            in_p2 = True
        if s.startswith("-") and not in_p2:
            line_idx += 1
        m = _NOTE_RE.match(s)
        if m and not in_p2 and m.group(1) != "F" and (lines_sel is None or line_idx in lines_sel):
            beat, length = int(m.group(2)), int(m.group(3))
            t0 = gap / 1000.0 + beat * beat_sec
            t1 = t0 + length * beat_sec
            midi = pitch_at(t0, t1, int(m.group(4)) + 60)
            if midi is not None:
                new_pitch = int(round(midi)) - 60
                if new_pitch != int(m.group(4)):
                    changed += 1
                txt = m.group(5)
                s = f"{m.group(1)} {beat} {length} {new_pitch}" + (f" {txt}" if txt is not None else "")
        out.append(s)
    return "\n".join(out) + ("\n" if text.endswith("\n") else ""), changed
