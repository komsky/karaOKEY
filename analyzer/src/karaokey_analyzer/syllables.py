"""Syllabification (pyphen en_US / pl_PL) and timing of syllables inside aligned words."""
from __future__ import annotations

import functools
import re
from dataclasses import dataclass
from typing import Optional

import numpy as np

VOWELS = set("aeiouyAEIOUYąęóĄĘÓéáíúàèìòùäöüÉÁ")
_PYPHEN_LANG = {"en": "en_US", "pl": "pl_PL"}


@dataclass
class Syllable:
    text: str
    start: float
    end: float
    word: int  # index into aligned words
    line: int
    word_end: bool
    confidence: float


@functools.lru_cache(maxsize=4)
def _dic(lang: str):
    try:
        import pyphen

        return pyphen.Pyphen(lang=_PYPHEN_LANG.get(lang, "en_US"), left=1, right=2)
    except Exception:
        return None


def _vowel_groups(s: str) -> int:
    return len(re.findall(r"[aeiouyąęóéáíúàèìòùäöü]+", s.lower()))


def split_word(word: str, lang: str = "en") -> list[str]:
    """Split a display word into syllable pieces that concatenate back to the word."""
    if len(word) <= 2:
        return [word]
    dic = _dic(lang)
    pieces: list[str] = []
    if dic is not None:
        pos = dic.positions(word)
        last = 0
        for p in pos:
            pieces.append(word[last:p])
            last = p
        pieces.append(word[last:])
    else:
        pieces = [word]
    if lang == "en":
        pieces = [q for pc in pieces for q in _rule_split(pc)]
    # English pyphen often misses split points (e.g. 'singing' ok, 'every' -> 'ev|ery'); fine.
    # merge pieces without vowels into a neighbour ("rhythm" edge cases, punctuation tails)
    merged: list[str] = []
    for k, pc in enumerate(pieces):
        nxt = pieces[k + 1][:1] if k + 1 < len(pieces) else ""
        if merged and not _has_vowel(pc, nxt, lang):
            merged[-1] += pc
        else:
            merged.append(pc)
    if len(merged) > 1 and not _has_vowel(merged[0], merged[1][:1], lang):
        merged[1] = merged[0] + merged[1]
        merged.pop(0)
    if lang == "en" and len(merged) == 1 and len(pieces) > 1:
        merged = _rule_split(word)  # pyphen split off a lone consonant ("C-ity"): split by rule instead
    # English: trailing silent 'e' piece ("ti-me") is not a syllable
    if lang == "en" and len(merged) > 1 and re.fullmatch(r"[^aeiouy]*e[^a-z]*", merged[-1].lower()) and _vowel_groups(merged[-1]) == 1 and len(re.sub(r"[^a-z]", "", merged[-1].lower())) <= 2:
        merged[-2] += merged.pop()
    return [p for p in merged if p] or [word]


def _has_vowel(piece: str, next_char: str = "", lang: str = "en") -> bool:
    """English 'y' before a vowel is a consonant ("you", "yes", "be-yond"); Polish 'y' is always a vowel."""
    low = piece.lower()
    for i, ch in enumerate(low):
        if ch not in VOWELS:
            continue
        if lang == "en" and ch == "y":
            after = low[i + 1] if i + 1 < len(low) else next_char.lower()
            if after and after in VOWELS and after != "y":
                continue
        return True
    return False


def _est_syllables(s: str) -> int:
    low = re.sub(r"[^a-z]", "", s.lower())
    n = len(re.findall(r"[aeiouy]+", low))
    if n > 1 and re.search(r"[^aeiouy]e$", low) and not re.search(r"[^aeiouy]le$", low):
        n -= 1  # silent final e
    if n > 1 and re.search(r"[^aeiouy]es$|[^aeiouyl]ed$", low) and not re.search(r"(ted|ded|ses|zes|ches|shes|ges|ces)$", low):
        n -= 1
    return max(1, n)


def _rule_split(piece: str) -> list[str]:
    """Rough English onset-maximising split for pieces pyphen left whole (e.g. 'singing', 'tonight')."""
    want = _est_syllables(piece)
    if want <= 1 or len(piece) < 4:
        return [piece]
    low = piece.lower()
    groups = [(m.start(), m.end()) for m in re.finditer(r"[aeiouy]+", low)]
    if low.endswith("e") and len(groups) > want:
        groups = groups[:-1]
    if re.search(r"[^aeiouy]e[sd]$", low) and len(groups) > want:
        groups = groups[:-1]
    if len(groups) < 2:
        return [piece]
    cuts = []
    for (a0, a1), (b0, b1) in zip(groups, groups[1:]):
        cons = b0 - a1
        if cons <= 1:
            cut = a1  # V-CV or V-V
        elif low[a1:b0] == "ng":
            cut = a1 + 2  # sing-ing
        else:
            cut = a1 + 1  # VC-CV
            if low[a1:a1 + 2] in ("th", "sh", "ch", "ph", "wh", "ck", "gh"):
                cut = a1 + 2 if cons > 2 else a1
        cuts.append(cut)
    out, last = [], 0
    for c in cuts:
        if 0 < c < len(piece) and c > last:
            out.append(piece[last:c])
            last = c
    out.append(piece[last:])
    return out


def syllable_count(word: str, lang: str = "en") -> int:
    return len(split_word(word, lang))


def _weight(piece: str, last: bool) -> float:
    v = sum(1 for ch in piece if ch in VOWELS)
    letters = sum(1 for ch in piece if ch.isalpha())
    w = 0.6 + 0.8 * min(v, 2) + 0.1 * letters
    if last:
        w *= 1.25  # sung phrases sustain the final syllable/vowel
    return w


def syllabify(words, lang: str, f0_midi: Optional[np.ndarray] = None, hop: float = 0.01, onsets: Optional[np.ndarray] = None) -> list[Syllable]:
    """words: AlignedWord-like objects (word, start, end, confidence, line)."""
    out: list[Syllable] = []
    for wi, w in enumerate(words):
        pieces = split_word(w.word, lang)
        dur = max(0.0, w.end - w.start)
        if len(pieces) == 1 or dur < 0.06 * len(pieces):
            if len(pieces) > 1 and dur < 0.06 * len(pieces):
                pieces = [w.word]
            out.append(Syllable(pieces[0], w.start, w.end, wi, w.line, True, w.confidence))
            continue
        ws = np.array([_weight(p, i == len(pieces) - 1) for i, p in enumerate(pieces)])
        bounds = w.start + dur * np.concatenate([[0.0], np.cumsum(ws) / ws.sum()])
        sb = getattr(w, "syl_bounds", None)
        if sb and len(sb) == len(pieces) + 1:
            bounds = np.clip(np.array(sb, float), w.start, w.end)
            bounds[0], bounds[-1] = w.start, w.end
        elif onsets is not None and len(onsets):
            bounds = _snap_inner(bounds, onsets)
        if f0_midi is not None:
            bounds = _refine_by_pitch(bounds, f0_midi, hop)
        for i, p in enumerate(pieces):
            out.append(Syllable(p, float(bounds[i]), float(bounds[i + 1]), wi, w.line, i == len(pieces) - 1, w.confidence))
    return out


def _snap_inner(bounds: np.ndarray, onsets: np.ndarray) -> np.ndarray:
    b = bounds.copy()
    for k in range(1, len(b) - 1):
        win = 0.4 * min(b[k] - b[k - 1], b[k + 1] - b[k])
        near = onsets[(onsets > b[k - 1] + 0.04) & (onsets < b[k + 1] - 0.04) & (np.abs(onsets - b[k]) <= win)]
        if len(near):
            b[k] = float(near[np.argmin(np.abs(near - b[k]))])
    return b


def _refine_by_pitch(bounds: np.ndarray, midi: np.ndarray, hop: float) -> np.ndarray:
    """Move inner syllable boundaries to a clear pitch jump (>= 1.5 st) near the proportional guess."""
    b = bounds.copy()
    for k in range(1, len(b) - 1):
        lo_t = b[k] - 0.4 * (b[k] - b[k - 1])
        hi_t = b[k] + 0.4 * (b[k + 1] - b[k])
        lo, hi = int(lo_t / hop), int(hi_t / hop)
        w = 4  # 40 ms windows each side
        best, best_i = 1.5, None
        for i in range(max(lo, w), min(hi, len(midi) - w)):
            left = midi[i - w:i]
            right = midi[i:i + w]
            if np.isnan(left).sum() > 1 or np.isnan(right).sum() > 1:
                continue
            d = abs(np.nanmedian(right) - np.nanmedian(left))
            if d > best:
                best, best_i = d, i
        if best_i is not None:
            b[k] = best_i * hop
    return b
