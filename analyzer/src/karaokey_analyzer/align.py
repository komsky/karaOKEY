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
    # the aligner found no sung audio for this word's line (written in the lyrics but skipped by the singer)
    unsung: bool = field(default=False, repr=False, compare=False)

    def to_json(self) -> dict:
        d = asdict(self)
        d.pop("syl_bounds", None)
        d.pop("unsung", None)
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
    # words Suno itself flags (success=false / low p_align) are often collapsed or displaced by seconds; drop
    # their times and re-derive them from confident neighbours (the audio refinement then places them on onsets)
    doubtful = [k and words[i].confidence < 0.45 for i, k in enumerate(known)]
    if sum(doubtful) <= 0.5 * sum(known):
        known = [k and not d for k, d in zip(known, doubtful)]
    # a confident word that still goes backwards in time vs. its confident neighbours is an outlier too
    ks = [i for i, k in enumerate(known) if k]
    for a, b, c in zip(ks, ks[1:], ks[2:]):
        if words[b].start < words[a].start - 0.05 and words[c].start >= words[a].start:
            known[b] = False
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
    d.mkdir(parents=True, exist_ok=True)
    log.info("downloading %s -> %s", MMS_REPO, d)
    try:  # resumable + verified (models.py); snapshot_download below is the fallback
        from .models import _hf_files
        from .downloads import download_file

        for f in _hf_files(MMS_REPO, d):
            download_file(f["url"], f["dest"], size=f.get("size"), sha256=f.get("sha256"))
        return d
    except Exception as e:
        if getattr(e, "code", None) == "network":
            raise  # names the URL that failed; huggingface_hub would only fail the same way, less clearly
        log.warning("resumable download of %s failed (%s); trying huggingface_hub", MMS_REPO, e)
    from huggingface_hub import snapshot_download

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


# --------------------------------------------------------------------------------------------
# 3b. Fallback v2: global syllable-to-onset DP (spectral-flux onsets + vocal activity, no model)


@dataclass
class OnsetAlignParams:
    dur_w: float = 0.35  # syllable duration prior weight (log-ratio^2)
    hold_w: float = 0.4  # same, line-final (held) syllables
    hold_x: float = 2.5  # line-final syllables are expected this many times longer
    unvoiced_w: float = 3.0  # cost per second of silence inside a syllable (beyond a consonant allowance)
    unvoiced_w2: float = 10.0  # ... plus this times seconds^2 (a long silence inside a line is very unlikely)
    onset_w: float = 1.0  # reward for starting a syllable on an onset of strength 1
    line_onset_w: float = 0.6  # extra reward at line starts
    junk_w: float = 2.5  # cost per second of vocal activity left unassigned (ad-libs, breaths, bleed)
    nogap_w: float = 0.6  # cost for a line break without any pause
    grid: float = 0.05  # weak candidate spacing inside active regions (syllables without a clear onset)
    max_syl: float = 3.5
    anchor_w: float = 1.0  # pull towards anchor (e.g. Suno) word starts, x confidence
    anchor_sigma: float = 0.1
    anchor_min_conf: float = 0.45
    anchor_cap: float = 25.0
    voiced_lead: float = 0.03  # consonant lead before voicing/pitch onsets
    active_close: float = 0.0
    energy_active_db: Optional[float] = None  # also count loud frames as vocal activity (full mix: f0 is patchy)  # close activity gaps up to this long (s); helps on a full mix with patchy f0
    pitch_w: float = 0.8  # pitch-change novelty mixed into the onset envelope
    flux_w: float = 1.0  # spectral-flux onsets (lower on a full mix: drums leak into the flux)
    uniform: float = 0.5  # 1 = every syllable weighs the same (melody rhythm, not letters, sets durations)
    loud_w: float = 1.0  # reward for syllables starting on loud (lead) vocals rather than quiet ad-libs/echoes
    junk_floor_db: float = -18.0  # unassigned activity this far below the loud vocals costs (almost) nothing
    loud_floor_db: float = -8.0
    skip_w: float = 0.3  # cost per unit of onset strength left inside a syllable (>120 ms after its start)
    max_gap: float = 45.0
    # a whole lyric line may be left unsung (Suno skips lines): cost w0 + w1 x its syllables, instead of squeezing it
    skip_line_w0: float = 1.0
    skip_line_w1: float = 0.25  # + the typical onset reward a placed syllable would earn (negative)


def _active_mask(voiced: np.ndarray, energy_db: Optional[np.ndarray], thr_db: float = -22.0) -> np.ndarray:
    a = voiced.copy()
    if energy_db is not None:
        n = min(len(a), len(energy_db))
        a[:n] &= energy_db[:n] > thr_db
        a[n:] = False
    return a


def onset_candidates_v2(active: np.ndarray, hop: float, peak_t: np.ndarray, peak_s: np.ndarray, hz: Optional[np.ndarray],
                        grid: float, lead: float = 0.0) -> tuple[np.ndarray, np.ndarray]:
    """`lead`: voicing/pitch onsets lag the syllable's consonant; move them this much earlier."""
    n = len(active)
    ts = [peak_t]
    ss = [peak_s]
    # voicing starts after >= 80 ms of inactivity: strong onsets
    inact = ~active
    starts = [i for i in range(1, n) if active[i] and inact[max(0, i - 8):i].all()]
    if starts:
        ts.append(np.maximum(0.0, np.array(starts) * hop - lead))
        ss.append(np.full(len(starts), 0.8))
    if hz is not None:
        po = onset_candidates(hz, hop)
        if len(po):
            ts.append(np.maximum(0.0, po - lead))
            ss.append(np.full(len(po), 0.4))
    g = max(1, int(round(grid / hop)))
    gi = np.where(active)[0]
    gi = gi[gi % g == 0]
    ts.append(gi * hop)
    ss.append(np.zeros(len(gi)))
    t = np.concatenate(ts)
    s = np.concatenate(ss)
    order = np.lexsort((-s, t))
    t, s = t[order], s[order]
    # merge candidates closer than 25 ms (keep the strongest)
    keep_t, keep_s = [], []
    for ti, si in zip(t, s):
        if keep_t and ti - keep_t[-1] < 0.025:
            if si > keep_s[-1]:
                keep_t[-1], keep_s[-1] = ti, si
            continue
        keep_t.append(ti)
        keep_s.append(si)
    return np.array(keep_t), np.array(keep_s)


def pitch_novelty(hz: np.ndarray, hop: float, win: float = 0.06) -> np.ndarray:
    """0..1 strength of a pitch step at each frame: |median(right) - median(left)| in semitones / 2, for
    stable-ish plateaus (vibrato-tolerant). Marks legato syllable changes that spectral flux misses."""
    from scipy.ndimage import median_filter

    v = hz > 0
    n = len(hz)
    if not v.any():
        return np.zeros(n)
    m = np.where(v, 69 + 12 * np.log2(np.where(v, hz, 1.0) / 440.0), np.nan)
    idx = np.where(v)[0]
    filled = m.copy()
    filled[~v] = np.interp(np.where(~v)[0], idx, m[idx])
    w = max(2, int(round(win / hop)))
    med = median_filter(filled, size=w, mode="nearest")
    # med centred at i covers [i - w/2, i + w/2); left plateau ends at i, right starts at i
    h = w // 2
    left = np.roll(med, h)
    right = np.roll(med, -h)
    d = np.abs(right - left)
    ok = v & np.roll(v, h) & np.roll(v, -h)
    d[~ok] = 0
    d[:w] = 0
    d[-w:] = 0
    return np.clip((d - 0.5) / 1.5, 0, 1)


def align_onsets(lyrics: Lyrics, lang: str, duration: float, hop: float, voiced: np.ndarray,
                 onset_env: np.ndarray, energy_db: Optional[np.ndarray] = None, hz: Optional[np.ndarray] = None,
                 params: Optional[OnsetAlignParams] = None, anchors: Optional[Sequence[AlignedWord]] = None
                 ) -> list[AlignedWord]:
    """Place every lyric syllable on an onset candidate with one global DP over the whole song.

    Within a line consecutive syllables are contiguous (silence inside a syllable costs), line breaks may span
    pauses (unassigned vocal activity costs: ad-libs, breaths), syllable lengths follow a weak tempo prior and
    syllables like to start on spectral-flux / voicing / pitch onsets.

    `anchors` (one AlignedWord per lyric word, e.g. Suno's timings) pull each word's first syllable towards the
    anchor start, weighted by its confidence: confident words get snapped to the nearest real onset, unreliable
    ones (success=false / low p_align) are re-placed by the audio evidence."""
    from .onsets import VocalFeatures
    from .syllables import _weight, split_word

    P = params or OnsetAlignParams()
    flat = lyrics.flat_words()
    if not flat:
        return []
    syl = []  # (line, word_idx, piece, weight, line_final)
    for wi, (w, li) in enumerate(flat):
        ps = split_word(w, lang)
        for k, p in enumerate(ps):
            syl.append((li, wi, p, _weight(p, k == len(ps) - 1)))
    N = len(syl)
    line_of = np.array([s[0] for s in syl])
    last_in_line = np.r_[line_of[1:] != line_of[:-1], True]
    w = np.array([s[3] for s in syl], float)
    w = P.uniform * w.mean() + (1 - P.uniform) * w

    n = max(len(voiced), int(np.ceil(duration / hop)))
    active = np.zeros(n, bool)
    a0 = _active_mask(voiced, energy_db)
    active[:len(a0)] = a0
    if P.energy_active_db is not None and energy_db is not None:
        from scipy.ndimage import median_filter

        es = median_filter(np.asarray(energy_db, float), 7, mode="nearest")
        m_ = min(n, len(es))
        active[:m_] |= es[:m_] > P.energy_active_db
    if P.active_close > 0:
        from scipy.ndimage import binary_closing

        k = int(round(P.active_close / hop))
        active = binary_closing(np.r_[np.zeros(k, bool), active, np.zeros(k, bool)], np.ones(k, bool))[k:-k]
    cumA = np.concatenate([[0.0], np.cumsum(active)]) * hop
    edb = np.full(n, -60.0)
    if energy_db is not None:
        m_ = min(n, len(energy_db))
        edb[:m_] = energy_db[:m_]
    loudw = np.where(active, np.clip((edb - P.junk_floor_db) / -P.junk_floor_db, 0.05, 1.0), 0.0)
    cumJ = np.concatenate([[0.0], np.cumsum(loudw)]) * hop
    env = P.flux_w * np.asarray(onset_env, float)
    if hz is not None and P.pitch_w > 0:
        pn = pitch_novelty(hz, hop)
        m = min(len(env), len(pn))
        env[:m] = np.maximum(env[:m], P.pitch_w * pn[:m])
    vf = VocalFeatures(hop, env, energy_db if energy_db is not None else np.zeros(len(env)))
    pt, ps_ = vf.peaks()
    if P.flux_w <= 0:  # peaks come from pitch novelty only
        pt = np.maximum(0.0, pt - P.voiced_lead)
    C, S = onset_candidates_v2(active, hop, pt, ps_, hz, P.grid, P.voiced_lead)
    if len(C) < N + 1:
        return []
    M = len(C)
    Cf = np.clip(np.round(C / hop).astype(int), 0, n)

    # end of the active run starting at each candidate (first >= 100 ms pause at least 100 ms later)
    gap_start = np.full(n + 1, n)
    run = 0
    nxt = n
    for f in range(n - 1, -1, -1):
        run = run + 1 if not active[f] else 0
        if run >= 10:
            nxt = f
        gap_start[f] = nxt
    off = np.array([gap_start[min(n, cf + 10)] for cf in Cf]) * hop
    off = np.maximum(off, C + 0.1)

    def act(a, b, cum=cumA):
        ia = np.clip(np.round(a / hop).astype(int), 0, n)
        ib = np.clip(np.round(b / hop).astype(int), 0, n)
        return np.maximum(cum[np.maximum(ia, ib)] - cum[ia], 0)

    def junk(a, b):
        return act(a, b, cumJ)

    total_w = w.sum()
    rate = max(0.05, act(np.array([0.0]), np.array([n * hop]))[0] / total_w)

    # in-line pairs
    def pairs(lo, hi):
        ks, js = [], []
        for k in range(M):
            j0 = np.searchsorted(C, C[k] + lo)
            j1 = np.searchsorted(C, C[k] + hi, side="right")
            if j1 > j0:
                ks.append(np.full(j1 - j0, k))
                js.append(np.arange(j0, j1))
        if not ks:
            return np.zeros(0, int), np.zeros(0, int)
        k = np.concatenate(ks)
        j = np.concatenate(js)
        o = np.argsort(j, kind="stable")
        return k[o], j[o]

    pk, pj = pairs(0.07, P.max_syl)
    pd = C[pj] - C[pk]
    p_unv = np.maximum(0, pd - act(C[pk], C[pj]) - 0.12)
    p_unv = P.unvoiced_w * p_unv + P.unvoiced_w2 * p_unv ** 2
    cumS = np.concatenate([[0.0], np.cumsum(S)])
    after = np.searchsorted(C, C + 0.12)

    def inner(k, endt):
        je = np.searchsorted(C, endt)
        return np.maximum(cumS[je] - cumS[np.minimum(after[k], je)], 0)

    p_unv = p_unv + P.skip_w * inner(pk, C[pj])
    tk, tj = pairs(0.15, P.max_gap)
    te = np.minimum(off[tk], C[tj])
    t_hold = np.maximum(te - C[tk], 0.03)
    t_unv = np.maximum(0, t_hold - act(C[tk], te) - 0.12)
    t_unv = P.unvoiced_w * t_unv + P.unvoiced_w2 * t_unv ** 2 + P.skip_w * inner(tk, te)
    t_junk = junk(te, C[tj])
    t_nogap = (C[tj] - te) < 0.08
    INF = 1e18

    def group_min(cost, gj):
        if len(cost) == 0:
            return np.full(M, INF), np.zeros(M, int)
        starts = np.r_[0, np.flatnonzero(gj[1:] != gj[:-1]) + 1]
        mins = np.minimum.reduceat(cost, starts)
        gid = np.repeat(np.arange(len(starts)), np.diff(np.r_[starts, len(cost)]))
        hit = np.flatnonzero(cost <= mins[gid])
        first = hit[np.r_[True, gid[hit][1:] != gid[hit][:-1]]]
        outv = np.full(M, INF)
        outa = np.zeros(M, int)
        outv[gj[first]] = cost[first]
        outa[gj[first]] = first
        return outv, outa

    from scipy.ndimage import maximum_filter1d

    sm = np.convolve(edb, np.ones(5) / 5, mode="same")
    fwdmax = maximum_filter1d(sm, 25, origin=-12)  # max over the next ~250 ms
    loud = fwdmax[np.clip(Cf, 0, n - 1)]
    anc_t = np.full(N, np.nan)
    anc_c = np.zeros(N)
    if anchors is not None and len(anchors) == len(flat):
        first_syl = {}
        for i in range(N):
            first_syl.setdefault(syl[i][1], i)
        for wi, aw in enumerate(anchors):
            anc_t[first_syl[wi]] = aw.start
            # words the source itself doubts (success=false / low p_align) are left to the audio evidence
            anc_c[first_syl[wi]] = aw.confidence if aw.confidence >= P.anchor_min_conf else 0.0

    def anchor_cost(i):
        if np.isnan(anc_t[i]) or anc_c[i] <= 0:
            return 0.0
        z = (C - anc_t[i]) / P.anchor_sigma
        return P.anchor_w * anc_c[i] * np.minimum(z * z, P.anchor_cap)

    node = -P.onset_w * S - P.loud_w * np.clip((loud - P.loud_floor_db) / -P.loud_floor_db, 0, 1)
    D = np.full((N, M), INF)
    BP = np.zeros((N, M), np.int32)
    SK = np.zeros((N, M), bool)  # D[i, j] reached by leaving the previous lyric line unsung
    first_of_line = np.r_[True, line_of[1:] != line_of[:-1]]
    line_start_idx = np.zeros(N, int)  # index of the first syllable of each syllable's line
    for i in range(1, N):
        line_start_idx[i] = i if first_of_line[i] else line_start_idx[i - 1]

    # leaving a line unsung forfeits its anchors: a confidently anchored line (Suno/CTC) is never skipped
    anc_forfeit = np.where(np.isnan(anc_t), 0.0, P.anchor_w * anc_c * P.anchor_cap)
    cum_forfeit = np.concatenate([[0.0], np.cumsum(anc_forfeit)])

    # a placed syllable earns about the onset/loudness reward of a typical good candidate: skipping forgoes it
    typical = float(np.mean(np.sort(node)[:min(M, N)])) if M else 0.0

    def skip_pen(first, n_syl):
        return (P.skip_line_w0 + (P.skip_line_w1 + typical) * n_syl
                + cum_forfeit[first + n_syl] - cum_forfeit[first])

    def line_transition(prev, wprev):
        exp = wprev * rate * P.hold_x
        return (prev[tk] + P.hold_w * np.log(t_hold / exp) ** 2 + t_unv + P.junk_w * t_junk + P.nogap_w * t_nogap)

    D0 = node - P.line_onset_w * S + P.junk_w * junk(np.zeros(M), C)
    D[0] = D0 + anchor_cost(0)
    for i in range(1, N):
        prev = D[i - 1]
        if line_of[i] == line_of[i - 1]:
            exp = w[i - 1] * rate
            cost = prev[pk] + P.dur_w * np.log(np.maximum(pd, 1e-3) / exp) ** 2 + p_unv
            v, a = group_min(cost, pj)
            BP[i] = np.where(v < INF, pk[a], 0)
            D[i] = v + node + anchor_cost(i)
        else:
            v, a = group_min(line_transition(prev, w[i - 1]), tj)
            BP[i] = np.where(v < INF, tk[a], 0)
            # or: the previous line (syllables ls..i-1) was not sung at all
            ls = line_start_idx[i - 1]
            n_prev = i - ls
            if ls >= 1 and P.skip_line_w0 < INF:
                v2, a2 = group_min(line_transition(D[ls - 1], w[ls - 1]) + skip_pen(ls, n_prev), tj)
                better = v2 < v
                v = np.where(better, v2, v)
                BP[i] = np.where(better & (v2 < INF), tk[a2], BP[i])
                SK[i] = better
            D[i] = v + node - P.line_onset_w * S + anchor_cost(i)
        D[i][~np.isfinite(D[i])] = INF
    end_e = np.minimum(off, duration)
    hold_last = np.maximum(end_e - C, 0.03)
    end_junk = P.junk_w * junk(end_e, np.full(M, n * hop))

    def final(i):
        return D[i] + P.hold_w * np.log(hold_last / (w[i] * rate * P.hold_x)) ** 2 + end_junk

    fin = final(N - 1)  # the first and last lines are never left unsung (intro/outro melodies would take them)
    j = int(np.argmin(fin))
    i = N - 1
    if fin[j] >= INF / 2:
        return []
    starts_idx = np.full(N, -1)
    while i >= 0:
        starts_idx[i] = j
        if SK[i, j]:
            ls = line_start_idx[i - 1]
            j = int(BP[i, j])
            i = ls - 1
        else:
            j = int(BP[i, j])
            i -= 1
    sung = starts_idx >= 0
    st = np.where(sung, C[np.maximum(starts_idx, 0)], np.nan)
    en = np.full(N, np.nan)
    nxt_start = duration
    for i in range(N - 1, -1, -1):
        if not sung[i]:
            continue
        if i + 1 < N and not last_in_line[i] and sung[i + 1]:
            en[i] = st[i + 1]
        else:
            en[i] = min(off[starts_idx[i]], nxt_start)
        nxt_start = st[i]
    _place_unsung(st, en, sung, line_of, w, duration)
    words: list[AlignedWord] = []
    for wi, (wd, li) in enumerate(flat):
        idx = [i for i in range(N) if syl[i][1] == wi]
        b = [float(st[i]) for i in idx] + [float(en[idx[-1]])]
        if all(sung[i] for i in idx):
            words.append(AlignedWord(wd, b[0], b[-1], 0.4, li, syl_bounds=b))
        else:
            words.append(AlignedWord(wd, b[0], b[-1], 0.05, li, syl_bounds=b, unsung=True))
    fix_monotonic(words)
    return words


def _place_unsung(st: np.ndarray, en: np.ndarray, sung: np.ndarray, line_of: np.ndarray, w: np.ndarray,
                  duration: float) -> None:
    """Syllables of lines the DP left unsung go into the pause between their placed neighbours (never moving
    those), proportional to their weights."""
    N = len(st)
    i = 0
    while i < N:
        if sung[i]:
            i += 1
            continue
        k = i
        while k < N and not sung[k]:
            k += 1
        prev_end = float(np.nanmax(en[:i])) if i > 0 and np.any(sung[:i]) else 0.0
        next_start = float(st[k]) if k < N else duration
        t0 = prev_end + min(0.15, 0.25 * max(0.0, next_start - prev_end))
        t1 = max(t0 + 0.03 * (k - i), next_start - min(0.15, 0.25 * max(0.0, next_start - prev_end)))
        ww = w[i:k] / w[i:k].sum()
        edges = t0 + (t1 - t0) * np.concatenate([[0], np.cumsum(ww)])
        st[i:k] = edges[:-1]
        en[i:k] = edges[1:]
        i = k


def onset_novelty(onset_env: np.ndarray, hz: Optional[np.ndarray], hop: float, pitch_w: float = 0.8) -> np.ndarray:
    env = np.asarray(onset_env, float).copy()
    if hz is not None:
        pn = pitch_novelty(hz, hop)
        m = min(len(env), len(pn))
        env[:m] = np.maximum(env[:m], pitch_w * pn[:m])
        v = hz > 0
        vs = np.r_[False, v[1:] & ~v[:-1]]
        m = min(len(env), len(vs))
        env[:m] = np.maximum(env[:m], 0.8 * vs[:m])
    return env


def estimate_offset(words: Sequence[AlignedWord], env: np.ndarray, hop: float, max_lag: float = 1.0,
                    min_gain: float = 0.08) -> float:
    """Global sync: lag (s) that best lines up the chart's word onsets with the vocal onset envelope
    (cross-correlation of a confidence-weighted impulse train, ±50 ms tolerance). 0 when there is no clear win."""
    n = len(env)
    if n == 0 or not words:
        return 0.0
    from scipy.ndimage import maximum_filter1d

    e = maximum_filter1d(np.asarray(env, float), 5)  # +-20 ms tolerance
    L = int(round(max_lag / hop))
    idx = np.array([int(round(w.start / hop)) for w in words])
    wt = np.array([max(0.05, w.confidence) for w in words])
    lags = np.arange(-L, L + 1)
    score = np.zeros(len(lags))
    for k, lag in enumerate(lags):
        j = idx + lag
        ok = (j >= 0) & (j < n)
        score[k] = float(np.sum(wt[ok] * e[j[ok]])) / max(1e-9, wt.sum())
    # smooth a little so a single lucky frame does not win
    score = np.convolve(score, np.ones(3) / 3, mode="same")
    best = int(np.argmax(score))
    zero = score[L]
    if score[best] - zero < min_gain * max(score[best], 1e-9):
        return 0.0
    return float(lags[best] * hop)


def shift_words(words: list[AlignedWord], lag: float, duration: float) -> None:
    for w in words:
        w.start = float(min(max(0.0, w.start + lag), duration))
        w.end = float(min(max(w.start, w.end + lag), duration))
        if w.syl_bounds:
            w.syl_bounds = [float(min(max(0.0, b + lag), duration)) for b in w.syl_bounds]
