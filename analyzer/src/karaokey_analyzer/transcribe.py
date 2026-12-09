"""Lyrics from the audio alone: drop an MP3 with no lyrics and get them transcribed locally.

Engine: Qwen3-ASR (Apache-2.0, Alibaba Qwen team) through Hugging Face transformers (`Qwen3ASRForConditionalGeneration`,
transformers >= 5.13). It is trained on singing and on whole songs with backing music, and on its authors' song
benchmarks it makes about half the word errors of Whisper large-v3 (M4Singer 6.0 vs 13.6 % WER, MIR-1k vocal 6.3 vs
11.7 %). English and Polish are both among its 30 languages. Two sizes: 1.7B (best, ~4.1 GB download) and 0.6B
(~1.6 GB, roughly 3x faster on a CPU).

How a song is transcribed:
1. phrases: the vocal stem (or the vocal-enhanced full mix) is cut at pauses in the singing (vocal-band energy at the
   10 ms grid, `phrase_segments`); each phrase becomes one lyric line, long ones are split at their quietest point.
2. each phrase is transcribed on its own (batched), the song's language detected from the first phrases (or forced
   when the import says en / pl) and then forced for every phrase so a Polish song does not drift into English.
3. lines are cleaned (repetition loops, filler-only / empty phrases dropped), long lines split, stanzas taken from long
   pauses, and repeated stanzas tagged `[Chorus]` (others `[Verse N]`), giving Suno-style lyrics that the normal
   import pipeline aligns word by word (MMS CTC + onset DP) exactly as if the user had pasted them.

The result is cached per audio (`.cache/<hash>/transcript-<model>-<lang>.json`) and written next to the song as
`lyrics.txt` so it can be corrected and re-imported. Env: `KARAOKEY_ASR_MODEL=qwen3-asr-1.7b|qwen3-asr-0.6b`,
`KARAOKEY_ASR_DTYPE=float32|bfloat16|float16` (default float32 on CPU, float16 on GPU), `KARAOKEY_ASR_BATCH` (default 4).
"""
from __future__ import annotations

import difflib
import logging
import math
import os
import re
import unicodedata
from dataclasses import dataclass, field
from pathlib import Path
from typing import Optional

import numpy as np

from .util import models_dir

log = logging.getLogger(__name__)

SR = 16000
ASR_MODELS = {
    # name -> (Hugging Face repo, download size MB)
    "qwen3-asr-1.7b": ("Qwen/Qwen3-ASR-1.7B-hf", 4088),
    "qwen3-asr-0.6b": ("Qwen/Qwen3-ASR-0.6B-hf", 1577),
}
DEFAULT_MODEL = "qwen3-asr-1.7b"
FAST_MODEL = "qwen3-asr-0.6b"
HF_PATTERNS = (".json", ".safetensors", ".jinja", ".txt")
LANG_NAMES = {"en": "English", "pl": "Polish"}
NAME_TO_CODE = {"english": "en", "polish": "pl"}

# phrase segmentation (seconds)
ACTIVE_DB = -32.0  # vocal-band energy (dB re. loud singing) counted as singing on a separated stem
ACTIVE_DB_MIX = -18.0  # on the vocal-enhanced full mix the floor is higher (pads / bass leak)
CLOSE_GAP = 0.3  # gaps shorter than this inside a phrase are breaths / consonants
LINE_GAP = 0.55  # a pause at least this long ends a lyric line
STANZA_GAP = 2.6  # a pause at least this long ends a stanza (blank line)
MIN_PHRASE = 0.35  # shorter blips are dropped (clicks, bleed, breaths)
MERGE_SHORT = 1.0  # phrases shorter than this join the closer neighbour when the gap allows
MAX_PHRASE = 11.0  # longer phrases are split at their quietest point
PAD = 0.15  # audio context added around each phrase for the model
MAX_LINE_WORDS = 11  # longer transcribed lines are split in two

# words that alone do not make a lyric line (sustained vowels, humming, ASR filler)
FILLER = {"oh", "ooh", "oo", "ah", "aah", "uh", "um", "mm", "mmm", "hmm", "la", "na", "yeah", "hey", "ha", "o", "a", "eh", "och", "ach"}
# typical ASR hallucinations on music / silence
HALLUCINATIONS = re.compile(
    r"(thank(s| you) for (watching|listening)|subscribe|subtitles? (by|from)|napisy|dzi[eę]kuj[eę] za uwag[eę]|"
    r"www\.|\.com\b|♪+|\[music\]|\(music\)|\bmusic\b$)",
    re.I,
)


@dataclass
class Phrase:
    start: float
    end: float
    text: str = ""
    language: Optional[str] = None

    @property
    def dur(self) -> float:
        return self.end - self.start


@dataclass
class Transcript:
    lyrics: str  # Suno-style lyrics text ([Verse 1] / [Chorus] tags, one line per phrase)
    language: str  # "en" / "pl" / other ISO code the model detected
    engine: str
    lines: list[dict] = field(default_factory=list)  # [{start, end, text, section}]

    def to_json(self) -> dict:
        return {"lyrics": self.lyrics, "language": self.language, "engine": self.engine, "lines": self.lines}

    @staticmethod
    def from_json(d: dict) -> "Transcript":
        return Transcript(d["lyrics"], d.get("language", "en"), d.get("engine", ""), d.get("lines", []))


# ---------------------------------------------------------------------------------------------- availability / models


def transcribe_available() -> bool:
    """Cheap check (no heavy import): torch + a transformers that knows Qwen3-ASR."""
    import importlib.util

    if any(importlib.util.find_spec(m) is None for m in ("torch", "transformers")):
        return False
    # look on disk: find_spec("transformers.models.qwen3_asr") would import transformers (and torch) here, which
    # races with an import running in another thread of the server
    spec = importlib.util.find_spec("transformers")
    roots = list(spec.submodule_search_locations or []) if spec else []
    return any((Path(r) / "models" / "qwen3_asr").is_dir() for r in roots)


def model_name(name: Optional[str] = None, quality: str = "best") -> str:
    """Explicit name > KARAOKEY_ASR_MODEL > 0.6B for quick imports when installed > 1.7B; and never start a 4 GB
    download mid-import when the small model is already there."""
    env = os.environ.get("KARAOKEY_ASR_MODEL", "").strip().lower()
    for cand in (name, env):
        if cand and cand in ASR_MODELS:
            return cand
    if asr_installed(FAST_MODEL) and (quality == "fast" or not asr_installed(DEFAULT_MODEL)):
        return FAST_MODEL
    return DEFAULT_MODEL


def asr_model_dir(name: str) -> Path:
    return models_dir() / "asr" / ASR_MODELS[name][0].split("/")[-1]


def asr_installed(name: str) -> bool:
    d = asr_model_dir(name)
    return (d / "config.json").exists() and any(d.glob("*.safetensors"))


def ensure_asr(name: str, job=None) -> Path:
    """Download the model (resumable, SHA-256 verified) unless it is there. config.json goes last, marking it done."""
    d = asr_model_dir(name)
    if asr_installed(name):
        return d
    repo = ASR_MODELS[name][0]
    d.mkdir(parents=True, exist_ok=True)
    log.info("downloading %s -> %s", repo, d)
    from .downloads import download_file, fmt_mb
    from .models import _hf_files

    files = _hf_files(repo, d, patterns=HF_PATTERNS)
    total = sum(int(f.get("size") or 0) for f in files) or 1
    done = 0
    last = [0.0]
    for f in files:
        def cb(b: int, _t: Optional[int], base=done) -> None:
            import time

            now = time.monotonic()
            if job and now - last[0] >= 0.5:
                last[0] = now
                job.progress("transcribe", 0.56, f"downloading the lyrics model {name}: {fmt_mb(base + b)} / {fmt_mb(total)} (first time only)")

        download_file(f["url"], f["dest"], size=f.get("size"), sha256=f.get("sha256"), progress=cb,
                      check=job.check if job else None)
        done += int(f.get("size") or 0)
    return d


# ---------------------------------------------------------------------------------------------- phrases


def _runs(mask: np.ndarray) -> list[tuple[int, int]]:
    """[start, end) index runs of True."""
    if not len(mask):
        return []
    m = np.concatenate([[False], mask.astype(bool), [False]])
    d = np.diff(m.astype(np.int8))
    return list(zip(np.where(d == 1)[0].tolist(), np.where(d == -1)[0].tolist()))


def phrase_segments(energy_db: np.ndarray, hop: float, separated: bool = True) -> list[tuple[float, float]]:
    """Sung phrases (start, end) in seconds from the vocal-band energy envelope (dB re. loud singing, 10 ms grid):
    frames above a floor are singing, gaps shorter than CLOSE_GAP are closed, blips dropped, phrases shorter than
    MERGE_SHORT joined to the nearer neighbour (when the gap is under STANZA_GAP), and phrases longer than
    MAX_PHRASE split at their quietest 0.2 s."""
    if energy_db is None or not len(energy_db):
        return []
    from scipy import ndimage

    e = ndimage.uniform_filter1d(np.asarray(energy_db, np.float64), max(1, int(round(0.05 / hop))) | 1)
    active = e > (ACTIVE_DB if separated else ACTIVE_DB_MIX)
    # close short gaps
    close = int(round(CLOSE_GAP / hop))
    for a, b in _runs(~active):
        if a > 0 and b < len(active) and b - a < close:
            active[a:b] = True
    segs = [(a * hop, b * hop) for a, b in _runs(active) if (b - a) * hop >= MIN_PHRASE]
    if not segs:
        return []
    # join short phrases to the nearer neighbour
    out: list[list[float]] = [list(s) for s in segs]
    changed = True
    while changed and len(out) > 1:
        changed = False
        for i, s in enumerate(out):
            if s[1] - s[0] >= MERGE_SHORT:
                continue
            gl = s[0] - out[i - 1][1] if i > 0 else math.inf
            gr = out[i + 1][0] - s[1] if i + 1 < len(out) else math.inf
            g = min(gl, gr)
            if g >= LINE_GAP * 1.6:
                continue
            j = i - 1 if gl <= gr else i + 1
            a, b = sorted((i, j))
            out[a] = [out[a][0], out[b][1]]
            del out[b]
            changed = True
            break
    # split long phrases at the quietest point away from the edges
    res: list[tuple[float, float]] = []
    stack = [tuple(s) for s in out]
    while stack:
        s0, s1 = stack.pop(0)
        if s1 - s0 <= MAX_PHRASE:
            res.append((s0, s1))
            continue
        i0, i1 = int(s0 / hop), int(s1 / hop)
        lo, hi = i0 + int(2.0 / hop), i1 - int(2.0 / hop)
        seg = ndimage.uniform_filter1d(e[lo:hi], max(1, int(0.2 / hop)) | 1) if hi > lo else np.array([])
        if len(seg):
            # quietest point, with a mild pull to the middle (6 dB at the edges) so flat stretches split evenly
            pull = 6.0 * np.abs(np.linspace(-1.0, 1.0, len(seg)))
            cut = (lo + int(np.argmin(seg + pull))) * hop
        else:
            cut = (s0 + s1) / 2
        stack[0:0] = [(s0, cut), (cut, s1)]
    return res


# ---------------------------------------------------------------------------------------------- text clean-up


def clean_line(text: str) -> str:
    """One transcribed phrase -> a lyric line: no surrounding quotes / music notes, collapsed spaces, a final full
    stop dropped (lyrics have no sentence punctuation at line ends; commas / ? / ! inside are kept)."""
    t = unicodedata.normalize("NFC", text or "").replace("\n", " ")
    t = re.sub(r"[♪♫🎵🎶]+", " ", t)
    t = re.sub(r"\s+", " ", t).strip().strip("\"'“”„«»")
    t = re.sub(r"[.。…]+$", "", t).strip()
    return t


def _words(t: str) -> list[str]:
    return re.findall(r"[\w'’-]+", t.lower())


def is_noise(text: str) -> bool:
    """Empty, filler-only ("oh oh oh"), or a known ASR hallucination."""
    w = _words(text)
    if not w:
        return True
    if HALLUCINATIONS.search(text) and len(w) <= 6:
        return True
    return all(x in FILLER for x in w) and len(w) <= 3


def dedupe_loops(text: str, max_rep: int = 4) -> str:
    """Collapse a word or a short phrase repeated more than `max_rep` times in a row (decoder loops)."""
    toks = text.split()
    out: list[str] = []
    i = 0
    while i < len(toks):
        best = (1, 1)  # (n-gram length, repeats)
        for n in range(1, 5):
            if i + n > len(toks):
                break
            pat = [t.lower().strip(",.!?") for t in toks[i:i + n]]
            r = 1
            while toks[i + r * n:i + (r + 1) * n] and [t.lower().strip(",.!?") for t in toks[i + r * n:i + (r + 1) * n]] == pat:
                r += 1
            if r > max_rep and r * n > best[0] * best[1]:
                best = (n, r)
        n, r = best
        if r > max_rep:
            out.extend(toks[i:i + n * max_rep])
            i += n * r
        else:
            out.append(toks[i])
            i += 1
    return " ".join(out)


def split_long(text: str, max_words: int = MAX_LINE_WORDS) -> list[str]:
    """Split an over-long line in two (recursively): at a comma / ! / ? nearest the middle, else at the middle."""
    toks = text.split()
    if len(toks) <= max_words:
        return [text]
    mid = len(toks) / 2
    cands = [i + 1 for i, t in enumerate(toks[:-1]) if t.endswith((",", "!", "?", ";", ":")) and 2 <= i + 1 <= len(toks) - 2]
    cut = min(cands, key=lambda c: abs(c - mid)) if cands and min(abs(c - mid) for c in cands) <= len(toks) / 4 else int(round(mid))
    a, b = " ".join(toks[:cut]).rstrip(",;:"), " ".join(toks[cut:])
    return split_long(a, max_words) + split_long(b, max_words)


def _norm_line(t: str) -> str:
    return " ".join(_words(t))


def build_lyrics(phrases: list[Phrase]) -> tuple[str, list[dict]]:
    """Phrases with text -> (Suno-style lyrics, [{start, end, text, section}]). Stanzas break at pauses >= STANZA_GAP;
    a stanza whose text recurs (similar enough to another stanza) is a [Chorus], the rest are numbered verses."""
    lines: list[dict] = []
    for p in phrases:
        parts = split_long(p.text)
        n = sum(len(x.split()) for x in parts) or 1
        t = p.start
        for x in parts:
            d = p.dur * len(x.split()) / n
            lines.append({"start": round(t, 2), "end": round(t + d, 2), "text": x})
            t += d
    if not lines:
        return "", []
    stanzas: list[list[dict]] = [[lines[0]]]
    for prev, ln in zip(lines, lines[1:]):
        if ln["start"] - prev["end"] >= STANZA_GAP or len(stanzas[-1]) >= 8:
            stanzas.append([])
        stanzas[-1].append(ln)
    keys = [" / ".join(_norm_line(l["text"]) for l in s) for s in stanzas]
    n = len(stanzas)
    sim = np.zeros((n, n))
    for i in range(n):
        for j in range(i + 1, n):
            if keys[i] and keys[j]:
                sim[i, j] = sim[j, i] = difflib.SequenceMatcher(None, keys[i], keys[j]).ratio()
    chorus = [bool(np.any(sim[i] >= 0.72)) for i in range(n)]
    out: list[str] = []
    verse = 0
    for i, s in enumerate(stanzas):
        if chorus[i]:
            name = "Chorus"
        else:
            verse += 1
            name = f"Verse {verse}"
        if out:
            out.append("")
        out.append(f"[{name}]")
        for ln in s:
            ln["section"] = name
            out.append(ln["text"])
    return "\n".join(out) + "\n", lines


# ---------------------------------------------------------------------------------------------- the model


class QwenASR:
    """Qwen3-ASR through transformers. Loaded once per process (the analyzer keeps it for the next import)."""

    _cache: dict[tuple[str, str], "QwenASR"] = {}

    def __init__(self, name: str, job=None):
        import torch
        from transformers import AutoProcessor, Qwen3ASRForConditionalGeneration

        from .device import torch_device

        d = ensure_asr(name, job)
        self.name = name
        self.device = torch_device()
        want = os.environ.get("KARAOKEY_ASR_DTYPE", "").strip().lower()
        if want not in ("float32", "bfloat16", "float16"):
            want = "float32" if self.device == "cpu" else "float16"
        self.dtype = getattr(torch, want)
        self.processor = AutoProcessor.from_pretrained(str(d))
        self.model = Qwen3ASRForConditionalGeneration.from_pretrained(str(d), dtype=self.dtype).to(self.device).eval()
        log.info("loaded %s on %s (%s)", name, self.device, want)

    @classmethod
    def get(cls, name: str, job=None) -> "QwenASR":
        from .device import torch_device

        key = (name, torch_device())
        if key not in cls._cache:
            cls._cache.clear()  # one model in memory at a time
            cls._cache[key] = QwenASR(name, job)
        return cls._cache[key]

    def run(self, clips: list[np.ndarray], languages: list[Optional[str]], prompt: Optional[str] = None) -> list[dict]:
        """Transcribe 16 kHz mono clips -> [{"language": name|None, "transcription": str}]."""
        import torch

        if not clips:
            return []
        inputs = self.processor.apply_transcription_request(
            [c.astype(np.float32) for c in clips], language=languages, prompt=[prompt] * len(clips) if prompt else None,
        ).to(self.device, self.dtype)
        longest = max(len(c) for c in clips) / SR
        max_new = int(min(320, 24 + 7 * longest))  # sung lyrics: ~3 words/s, ~1.4 tokens/word, with headroom
        with torch.inference_mode():
            out = self.model.generate(**inputs, max_new_tokens=max_new, do_sample=False, num_beams=1)
        gen = out[:, inputs["input_ids"].shape[1]:]
        parsed = self.processor.decode(gen, return_format="parsed")
        if isinstance(parsed, dict):
            parsed = [parsed]
        res = []
        for p, lang in zip(parsed, languages):
            res.append({"language": p.get("language") or lang, "transcription": p.get("transcription") or ""})
        return res


def _lang_code(name: Optional[str]) -> Optional[str]:
    if not name:
        return None
    n = name.strip().lower()
    if n in NAME_TO_CODE:
        return NAME_TO_CODE[n]
    try:
        from transformers.models.qwen3_asr.processing_qwen3_asr import LANGUAGE_CODE_TO_NAME

        for code, full in LANGUAGE_CODE_TO_NAME.items():
            if full.lower() == n:
                return code
    except Exception:  # noqa: BLE001
        pass
    return n[:2]


def _clips(audio16: np.ndarray, phrases: list[Phrase]) -> list[np.ndarray]:
    n = len(audio16)
    out = []
    for p in phrases:
        a, b = max(0, int((p.start - PAD) * SR)), min(n, int((p.end + PAD) * SR))
        c = audio16[a:b].astype(np.float32)
        peak = float(np.max(np.abs(c))) if len(c) else 0.0
        if peak > 1e-4:
            c = c * (0.9 / peak)  # the stems of quiet songs are often far below full scale
        out.append(c)
    return out


def transcribe(audio: np.ndarray, sr: int, *, separated: bool = True, language: Optional[str] = None,
               model: Optional[str] = None, quality: str = "best", job=None, engine=None) -> Transcript:
    """Lyrics of a song from its vocal stem (`separated`) or full mix. `language`: "en" / "pl" to force, None to
    detect. `engine`: anything with QwenASR.run's signature (tests)."""
    from .audio import resample
    from .onsets import vocal_features

    name = model_name(model, quality)
    a16 = resample(np.asarray(audio, np.float32), sr, SR) if sr != SR else np.asarray(audio, np.float32)
    if not separated:
        from .onsets import vocal_enhance

        sig = vocal_enhance(a16, SR)
    else:
        sig = a16
    feats = vocal_features(sig, SR)
    segs = phrase_segments(feats.energy_db, feats.hop, separated)
    phrases = [Phrase(s, e) for s, e in segs]
    if job:
        job.progress("transcribe", 0.56, f"found {len(phrases)} sung phrases; loading the lyrics model ({name})")
    if not phrases:
        return Transcript("", language or "en", name, [])
    asr = engine or QwenASR.get(name, job)
    # the model listens to the separated vocals (clean) or the full mix (it is trained on songs with music too)
    clips = _clips(a16, phrases)
    batch = max(1, int(os.environ.get("KARAOKEY_ASR_BATCH", "4") or 4))
    forced = LANG_NAMES.get(language or "") or None
    detected: dict[str, float] = {}
    if forced is None:
        # language from the longest few phrases (auto-detect), then forced for the whole song
        probe = sorted(range(len(phrases)), key=lambda i: -phrases[i].dur)[:min(6, len(phrases))]
        res = asr.run([clips[i] for i in probe], [None] * len(probe))
        for i, r in zip(probe, res):
            code = _lang_code(r["language"])
            if code:
                detected[code] = detected.get(code, 0.0) + phrases[i].dur
            phrases[i].text, phrases[i].language = r["transcription"], r["language"]
        lang = max(detected, key=detected.get) if detected else "en"
        forced_name = LANG_NAMES.get(lang)
        if forced_name is None:
            try:
                from transformers.models.qwen3_asr.processing_qwen3_asr import LANGUAGE_CODE_TO_NAME

                forced_name = LANGUAGE_CODE_TO_NAME.get(lang)
            except Exception:  # noqa: BLE001
                forced_name = None
        # re-run the probes only if their detected language differs from the song's
        redo = [i for i in probe if _lang_code(phrases[i].language) != lang]
        todo = sorted(set(range(len(phrases))) - set(probe) | set(redo))
    else:
        lang = language or "en"
        forced_name = forced
        todo = list(range(len(phrases)))
    for k in range(0, len(todo), batch):
        if job:
            job.check()
            job.progress("transcribe", 0.56 + 0.04 * k / max(1, len(todo)),
                         f"transcribing lyrics ({LANG_NAMES.get(lang, lang)}): phrase {k + 1}-{min(len(todo), k + batch)} of {len(todo)}")
        idx = todo[k:k + batch]
        res = asr.run([clips[i] for i in idx], [forced_name] * len(idx))
        for i, r in zip(idx, res):
            phrases[i].text, phrases[i].language = r["transcription"], forced_name
    kept: list[Phrase] = []
    for p in phrases:
        t = clean_line(dedupe_loops(p.text or ""))
        if is_noise(t):
            continue
        p.text = t
        kept.append(p)
    lyrics, lines = build_lyrics(kept)
    if job:
        job.progress("transcribe", 0.6, f"transcribed {len(lines)} lyric lines ({LANG_NAMES.get(lang, lang)})")
    return Transcript(lyrics, lang, name, lines)
