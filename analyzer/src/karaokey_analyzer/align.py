"""Word alignment: Suno aligned words -> MMS CTC forced alignment -> model-free vocal-activity fallback."""
from __future__ import annotations

import difflib
import json
import logging
import math
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Optional, Sequence

import numpy as np

from .lyrics import LyricLine, Lyrics, ascii_fold, norm_word
from .syllables import syllable_count
from .util import models_dir

log = logging.getLogger(__name__)

MMS_REPO = "MahmoudAshraf/mms-300m-1130-forced-aligner"


@dataclass
class AlignedWord:
    word: str
    start: float
    end: float
    confidence: float
    line: int
    # optional syllable boundary times (len = syllables + 1) when the aligner already knows them
    syl_bounds: Optional[list[float]] = field(default=None, repr=False, compare=False)

    def to_json(self) -> dict:
        d = asdict(self)
        d.pop("syl_bounds", None)
        d["start"] = round(d["start"], 3)
        d["end"] = round(d["end"], 3)
        d["confidence"] = round(d["confidence"], 3)
        return d


# --------------------------------------------------------------------------------------------
# helpers


def interpolate_missing(words: list[AlignedWord], known: list[bool], duration: float) -> None:
    """Fill timings of unknown words between known neighbours, proportional to character count."""
    n = len(words)
    i = 0
    while i < n:
        if known[i]:
            i += 1
            continue
        j = i
        while j < n and not known[j]:
            j += 1
        t0 = words[i - 1].end if i > 0 else max(0.0, (words[j].start if j < n else duration) - 0.4 * (j - i) - 0.2)
        t1 = words[j].start if j < n else min(duration, t0 + 0.4 * (j - i) + 0.2)
        if t1 <= t0:
            t1 = t0 + 0.05 * (j - i)
        lens = np.array([max(1, len(norm_word(w.word))) for w in words[i:j]], float)
        edges = t0 + (t1 - t0) * np.concatenate([[0], np.cumsum(lens) / lens.sum()])
        for k in range(i, j):
            words[k].start, words[k].end = float(edges[k - i]), float(edges[k - i + 1])
            words[k].confidence = min(words[k].confidence, 0.2)
        i = j


def fix_monotonic(words: list[AlignedWord]) -> None:
    for i in range(1, len(words)):
        if words[i].start < words[i - 1].end:
            if words[i].start >= words[i - 1].start:
                words[i - 1].end = words[i].start
            else:
                words[i].start = words[i - 1].end
        if words[i].end < words[i].start:
            words[i].end = words[i].start
    for w in words:
        if w.end - w.start < 0.03:
            w.end = w.start + 0.03


# --------------------------------------------------------------------------------------------
# 1. Suno


def lyrics_from_suno_words(suno_words) -> Lyrics:
    lines: list[LyricLine] = []
    for w in suno_words:
        if w.newline_before or not lines:
            lines.append(LyricLine(words=[], section=w.section))
        elif w.section and not lines[-1].section and not lines[-1].words:
            lines[-1].section = w.section
        lines[-1].words.append(w.text)
    return Lyrics(lines=[ln for ln in lines if ln.words])


def align_suno(lyrics: Lyrics, suno_words, duration: float) -> tuple[Lyrics, list[AlignedWord]]:
    """Map Suno's word timings onto our lyric words (sequence match, tolerant of differences)."""
    if not lyrics.lines:
        lyrics = lyrics_from_suno_words(suno_words)
    flat = lyrics.flat_words()
    words = [AlignedWord(w, 0.0, 0.0, 0.0, li) for w, li in flat]
    a = [norm_word(w) for w, _ in flat]
    b = [norm_word(s.text) for s in suno_words]
    known = [False] * len(words)
    sm = difflib.SequenceMatcher(None, a, b, autojunk=False)
    for tag, i1, i2, j1, j2 in sm.get_opcodes():
        if tag == "equal" or (tag == "replace" and i2 - i1 == j2 - j1):
            for k in range(i2 - i1):
                s = suno_words[j1 + k]
                ratio = 1.0 if tag == "equal" else difflib.SequenceMatcher(None, a[i1 + k], b[j1 + k]).ratio()
                if tag == "replace" and ratio < 0.5:
                    continue
                w = words[i1 + k]
                w.start, w.end = s.start, s.end
                w.confidence = s.confidence * (1.0 if tag == "equal" else 0.7)
                known[i1 + k] = True
        elif tag == "replace":
            # merged/split words ("gonna" vs "gon na"): spread the suno span over our words
            span0, span1 = suno_words[j1].start, suno_words[j2 - 1].end
            conf = min(s.confidence for s in suno_words[j1:j2]) * 0.6
            lens = np.array([max(1, len(x)) for x in a[i1:i2]], float)
            edges = span0 + (span1 - span0) * np.concatenate([[0], np.cumsum(lens) / lens.sum()])
            for k in range(i1, i2):
                words[k].start, words[k].end, words[k].confidence = float(edges[k - i1]), float(edges[k - i1 + 1]), conf
                known[k] = True
    if not any(known):
        raise RuntimeError("Suno aligned words did not match the lyrics")
    interpolate_missing(words, known, duration)
    fix_monotonic(words)
    return lyrics, words


# --------------------------------------------------------------------------------------------
# 2. CTC forced alignment (MMS, multilingual incl. Polish)


def ctc_viterbi(log_probs: np.ndarray, targets: Sequence[int], blank: int) -> tuple[np.ndarray, np.ndarray]:
    """CTC forced alignment. Returns (token_start_frame, token_end_frame_exclusive) per target token."""
    T = log_probs.shape[0]
    L = len(targets)
    if L == 0:
        return np.zeros(0, int), np.zeros(0, int)
    S = 2 * L + 1
    lab = np.full(S, blank, dtype=np.int64)
    lab[1::2] = np.asarray(targets)
    skip = np.zeros(S, bool)
    skip[3::2] = lab[3::2] != lab[1:-2:2]
    neg = -1e30
    alpha = np.full(S, neg)
    alpha[0] = log_probs[0, blank]
    alpha[1] = log_probs[0, lab[1]]
    bp = np.zeros((T, S), dtype=np.uint8)
    for t in range(1, T):
        a1 = np.concatenate([[neg], alpha[:-1]])
        a2 = np.concatenate([[neg, neg], alpha[:-2]])
        a2[~skip] = neg
        stack = np.stack([alpha, a1, a2])
        arg = stack.argmax(axis=0)
        alpha = stack[arg, np.arange(S)] + log_probs[t, lab]
        bp[t] = arg
    if S >= 2 and alpha[S - 2] > alpha[S - 1]:
        s = S - 2
    else:
        s = S - 1
    if alpha[s] <= neg / 2:
        raise RuntimeError("audio too short for the lyrics (CTC alignment impossible)")
    path = np.empty(T, dtype=np.int64)
    path[T - 1] = s
    for t in range(T - 1, 0, -1):
        s -= int(bp[t, s])
        path[t - 1] = s
    starts = np.full(L, -1)
    ends = np.full(L, -1)
    for t in range(T):
        st = path[t]
        if st % 2 == 1:
            k = st // 2
            if starts[k] < 0:
                starts[k] = t
            ends[k] = t + 1
    return starts, ends


def mms_model_dir() -> Path:
    return models_dir() / "align" / MMS_REPO.split("/")[-1]


def ctc_available() -> bool:
    """Cheap check (no heavy import): torch + transformers installed."""
    import importlib.util

    return all(importlib.util.find_spec(m) is not None for m in ("torch", "transformers"))


def ensure_mms(progress=None) -> Path:
    d = mms_model_dir()
    if (d / "config.json").exists() and any(d.glob("*.safetensors")) or (d / "pytorch_model.bin").exists():
        return d
    from huggingface_hub import snapshot_download

    d.mkdir(parents=True, exist_ok=True)
    log.info("downloading %s -> %s", MMS_REPO, d)
    snapshot_download(MMS_REPO, local_dir=str(d), allow_patterns=["*.json", "*.safetensors", "*.txt"])
    return d


def ctc_emissions(audio16: np.ndarray, job=None) -> tuple[np.ndarray, dict[str, int], float]:
    """Run the MMS CTC model in 30 s windows (2 s context). Returns log_probs (T,V), vocab, sec/frame."""
    import torch
    from transformers import Wav2Vec2ForCTC

    from .device import torch_device

    d = ensure_mms()
    vocab = json.loads((d / "vocab.json").read_text(encoding="utf-8"))
    if isinstance(next(iter(vocab.values())), dict):  # {lang: {tok: id}}
        vocab = next(iter(vocab.values()))
    dev = torch_device()
    model = Wav2Vec2ForCTC.from_pretrained(str(d)).to(dev).eval()
    sr = 16000
    stride = 320
    win, ctx = 30 * sr, 2 * sr
    outs = []
    n = len(audio16)
    nwin = max(1, math.ceil(n / win))
    with torch.inference_mode():
        for i, off in enumerate(range(0, n, win)):
            a0, a1 = max(0, off - ctx), min(n, off + win + ctx)
            x = audio16[a0:a1].astype(np.float32)
            x = (x - x.mean()) / np.sqrt(x.var() + 1e-7)
            if len(x) < 400:
                x = np.pad(x, (0, 400 - len(x)))
            logits = model(torch.from_numpy(x)[None].to(dev)).logits[0]
            lp = torch.log_softmax(logits.float(), dim=-1).cpu().numpy()
            f0_ = int(round((off - a0) / stride))
            f1_ = f0_ + int(math.ceil((min(n, off + win) - off) / stride))
            outs.append(lp[f0_:min(f1_, len(lp))])
            if job:
                job.check()
                job.progress("align", 0.55 + 0.15 * (i + 1) / nwin, f"aligning lyrics (window {i + 1}/{nwin})")
    return np.concatenate(outs), vocab, stride / sr


def align_ctc(audio: np.ndarray, sr: int, lyrics: Lyrics, job=None) -> list[AlignedWord]:
    from .audio import resample

    a16 = resample(audio, sr, 16000)
    lp, vocab, spf = ctc_emissions(a16, job)
    blank = vocab.get("<blank>", vocab.get("<pad>", 0))
    flat = lyrics.flat_words()
    targets: list[int] = []
    spans: list[tuple[int, int]] = []
    for w, _ in flat:
        s = ascii_fold(w.lower())
        ids = [vocab[ch] for ch in s if ch in vocab and ch not in ("|", " ")]
        spans.append((len(targets), len(targets) + len(ids)))
        targets.extend(ids)
    starts, ends = ctc_viterbi(lp, targets, blank)
    words: list[AlignedWord] = []
    known: list[bool] = []
    probs = np.exp(lp)
    for (w, li), (t0, t1) in zip(flat, spans):
        if t1 <= t0 or starts[t0] < 0:
            words.append(AlignedWord(w, 0, 0, 0.2, li))
            known.append(False)
            continue
        f0_, f1_ = int(starts[t0]), int(ends[t1 - 1])
        conf = float(np.mean([probs[starts[k], targets[k]] for k in range(t0, t1) if starts[k] >= 0]))
        words.append(AlignedWord(w, f0_ * spf, f1_ * spf, max(0.05, min(1.0, conf)), li))
        known.append(True)
    duration = len(a16) / 16000
    interpolate_missing(words, known, duration)
    extend_ends(words, duration)
    fix_monotonic(words)
    return words


def extend_ends(words: list[AlignedWord], duration: float, max_gap: float = 1.0, tail: float = 1.2) -> None:
    """CTC emissions are peaky: a word 'ends' at its last letter spike although the vowel is sustained.
    Extend each word to the next word's start (same line, short gap) or by `tail` at line ends; the pipeline
    trims unvoiced stretches afterwards using the f0 curve."""
    for i, w in enumerate(words):
        nxt = words[i + 1] if i + 1 < len(words) else None
        if nxt is not None and nxt.line == w.line and nxt.start - w.end <= max_gap:
            w.end = max(w.end, nxt.start)
        else:
            limit = nxt.start if nxt is not None else duration
            w.end = max(w.end, min(limit - 0.05, w.end + tail))


# --------------------------------------------------------------------------------------------
# 3. Fallback: distribute lyric syllables over detected vocal activity (no model needed)


def voiced_segments(voiced: np.ndarray, hop: float, close_gap: float = 0.15, min_len: float = 0.08) -> list[tuple[float, float]]:
    segs: list[list[float]] = []
    n = len(voiced)
    i = 0
    while i < n:
        if voiced[i]:
            j = i
            while j < n and voiced[j]:
                j += 1
            s, e = i * hop, j * hop
            if segs and s - segs[-1][1] < close_gap:
                segs[-1][1] = e
            else:
                segs.append([s, e])
            i = j
        else:
            i += 1
    return [(s, e) for s, e in segs if e - s >= min_len]


def onset_candidates(hz: np.ndarray, hop: float, min_jump: float = 0.8) -> np.ndarray:
    """Likely note/syllable onsets from the f0 curve: voicing starts after a short gap, and stable pitch jumps."""
    v = hz > 0
    out: list[float] = []
    n = len(v)
    for i in range(1, n):
        if v[i] and not v[i - 1]:
            out.append(i * hop)
    midi = np.where(v, 69 + 12 * np.log2(np.where(v, hz, 1.0) / 440.0), np.nan)
    w = max(2, int(round(0.05 / hop)))
    last = -1
    i = w
    while i < n - w:
        left, right = midi[i - w:i], midi[i:i + w]
        if not (np.isnan(left).any() or np.isnan(right).any()):
            d = abs(np.median(right) - np.median(left))
            if d >= min_jump and np.std(left) < 0.6 and np.std(right) < 0.6:
                # take the steepest point near i
                j = i - w // 2 + int(np.argmax(np.abs(np.diff(midi[i - w // 2:i + w // 2 + 1]))))
                if j - last > w:
                    out.append(j * hop + hop)
                    last = j
                i += w
                continue
        i += 1
    return np.array(sorted(out))


def snap_boundaries(words: list[AlignedWord], onsets: np.ndarray, frac: float = 0.4) -> None:
    """Move boundaries between consecutive words of a line to the nearest onset candidate."""
    if len(onsets) == 0:
        return
    for i in range(1, len(words)):
        a, b = words[i - 1], words[i]
        if a.line != b.line:
            continue
        t = b.start
        win = frac * min(a.end - a.start, b.end - b.start)
        k = np.searchsorted(onsets, t)
        cands = [onsets[j] for j in (k - 1, k) if 0 <= j < len(onsets) and abs(onsets[j] - t) <= win]
        if cands:
            c = min(cands, key=lambda x: abs(x - t))
            if a.start + 0.05 < c < b.end - 0.05:
                gap = max(0.0, b.start - a.end)
                b.start = float(c)
                a.end = float(min(a.end, c) if gap > 0 and a.end <= c else c)


def align_fallback(voiced: np.ndarray, hop: float, lyrics: Lyrics, lang: str, duration: float, hz: Optional[np.ndarray] = None) -> list[AlignedWord]:
    flat = lyrics.flat_words()
    if not flat:
        return []
    syl = [[syllable_count(w, lang) for w in ln.words] for ln in lyrics.lines]
    line_syl = np.array([max(1, sum(s)) for s in syl], float)
    segs = voiced_segments(voiced, hop)
    L = len(lyrics.lines)
    if not segs:
        segs = [(duration * 0.05, duration * 0.95)]
    if len(segs) >= L:
        groups = _dp_lines_to_segments(segs, line_syl)
    else:
        groups = None
    words: list[AlignedWord] = []
    if groups is None:
        # not enough pauses: map all syllables proportionally over total voiced time
        allsegs = segs
        total = float(line_syl.sum())
        pos = 0.0
        for li, ln in enumerate(lyrics.lines):
            for w, n in zip(ln.words, syl[li]):
                s = _voiced_pos(allsegs, pos / total, start=True)
                pos += n
                e = _voiced_pos(allsegs, pos / total, start=False)
                words.append(AlignedWord(w, s, e, 0.25, li))
    else:
        for li, (a, b) in enumerate(groups):
            sub = segs[a:b + 1]
            total = float(line_syl[li])
            pos = 0.0
            for w, n in zip(lyrics.lines[li].words, syl[li]):
                s = _voiced_pos(sub, pos / total, start=True)
                pos += n
                e = _voiced_pos(sub, pos / total, start=False)
                words.append(AlignedWord(w, s, e, 0.3, li))
    fix_monotonic(words)
    if hz is not None:
        onsets = onset_candidates(hz, hop)
        _refine_lines_with_onsets(words, lyrics, lang, onsets)
        fix_monotonic(words)
    return words


def _refine_lines_with_onsets(words: list[AlignedWord], lyrics: Lyrics, lang: str, onsets: np.ndarray) -> None:
    """Within each line, place syllable boundaries on detected onsets (DP), then derive word edges."""
    from .syllables import _weight, split_word

    by_line: dict[int, list[int]] = {}
    for i, w in enumerate(words):
        by_line.setdefault(w.line, []).append(i)
    for li, idxs in by_line.items():
        t0, t1 = words[idxs[0]].start, words[idxs[-1]].end
        pieces = [split_word(words[i].word, lang) for i in idxs]
        weights = [_weight(p, k == len(ps) - 1) for ps in pieces for k, p in enumerate(ps)]
        n = len(weights)
        if n < 2:
            continue
        cands = onsets[(onsets > t0 + 0.06) & (onsets < t1 - 0.06)]
        if len(cands) < n - 1:
            continue
        b = dp_boundaries(t0, t1, np.array(weights, float), cands)
        k = 0
        for i, ps in zip(idxs, pieces):
            words[i].start = float(b[k])
            words[i].syl_bounds = [float(x) for x in b[k:k + len(ps) + 1]]
            k += len(ps)
            words[i].end = float(b[k])
            words[i].confidence = 0.35


def dp_boundaries(t0: float, t1: float, weights: np.ndarray, cands: np.ndarray, skip_cost: float = 0.35) -> np.ndarray:
    """Choose len(weights)-1 inner boundaries among candidate times so that segment durations match the
    weight proportions (log-ratio cost) while using as many candidates as possible."""
    n = len(weights)
    pts = np.concatenate([[t0], cands, [t1]])
    M = len(pts)
    exp = (t1 - t0) * weights / weights.sum()
    INF = 1e18
    dp = np.full((n + 1, M), INF)
    arg = np.zeros((n + 1, M), dtype=np.int64)
    dp[0, 0] = 0.0
    for i in range(1, n + 1):
        js = [M - 1] if i == n else range(i, M - 1 - (n - i) + 1)
        for j in js:
            ks = np.arange(i - 1, j)
            prev = dp[i - 1, ks]
            ok = prev < INF
            if not ok.any():
                continue
            d = np.maximum(pts[j] - pts[ks], 1e-3)
            c = prev + np.log(d / exp[i - 1]) ** 2 + skip_cost * (j - ks - 1)
            c[~ok] = INF
            m = int(np.argmin(c))
            dp[i, j] = c[m]
            arg[i, j] = ks[m]
    out = np.zeros(n + 1)
    j = M - 1
    for i in range(n, 0, -1):
        out[i] = pts[j]
        j = int(arg[i, j])
    out[0] = t0
    return out


def _voiced_pos(segs: list[tuple[float, float]], frac: float, start: bool) -> float:
    durs = np.array([e - s for s, e in segs])
    total = durs.sum()
    p = frac * total
    acc = 0.0
    for (s, e), d in zip(segs, durs):
        if (start and p < acc + d - 1e-9) or (not start and p <= acc + d + 1e-9):
            return float(s + (p - acc))
        acc += d
    return float(segs[-1][1])


def _dp_lines_to_segments(segs: list[tuple[float, float]], line_syl: np.ndarray) -> list[tuple[int, int]]:
    """Assign consecutive voiced segments to lyric lines; cost = log-ratio of voiced time vs syllables,
    with a bonus for breaking lines at long pauses."""
    n, L = len(segs), len(line_syl)
    dur = np.array([e - s for s, e in segs])
    cum = np.concatenate([[0], np.cumsum(dur)])
    gaps = np.array([segs[k + 1][0] - segs[k][1] for k in range(n - 1)] + [10.0])
    rate = cum[-1] / line_syl.sum()
    bonus = 0.6 * np.log1p(gaps / 0.3)
    INF = 1e18
    dp = np.full((L, n), INF)
    arg = np.zeros((L, n), dtype=np.int64)
    # line 0 covers segments 0..b
    v = cum[1:] - cum[0]
    dp[0] = np.log(np.maximum(v, 1e-3) / (line_syl[0] * rate)) ** 2 - bonus
    for i in range(1, L):
        for b in range(i, n - (L - 1 - i)):
            a = np.arange(i, b + 1)  # line i covers a..b, previous ends at a-1
            vt = cum[b + 1] - cum[a]
            c = dp[i - 1, a - 1] + np.log(np.maximum(vt, 1e-3) / (line_syl[i] * rate)) ** 2
            k = int(np.argmin(c))
            dp[i, b] = c[k] - bonus[b]
            arg[i, b] = a[k]
    groups = []
    b = n - 1
    for i in range(L - 1, -1, -1):
        a = int(arg[i, b]) if i > 0 else 0
        groups.append((a, b))
        b = a - 1
    return groups[::-1]
