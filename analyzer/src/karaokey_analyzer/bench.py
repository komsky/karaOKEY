"""Timing/pitch benchmark on synthetic songs with ground truth (`karaokey-analyzer bench`).

Modes:
  stem      vocal stem given (= perfect separation), no forced-alignment model (fallback aligner)
  mix       full mix only, no separation and no model (worst case)
  suno      vocal stem + Suno-like aligned words (jitter, global offset, ~12% bad words with low p_align)
  suno-mix  full mix + Suno-like aligned words
  ctc       vocal stem + simulated MMS CTC output (order right, jittered/late/collapsed words, +120 ms bias)
  ctc-mix   full mix + simulated CTC output

Real-model modes (need the `full` extra and `download-models`; not in the default set, see REAL_MODES):
  sep           real vocal separation (audio-separator, Mel-Band RoFormer) of the mix, model-free aligner
  sep-ctc       real separation + real MMS CTC forced alignment (= the app's "best" import)
  real-ctc      true vocal stem + real MMS CTC forced alignment
  real-ctc-mix  full mix (no separation) + real MMS CTC forced alignment
A real-model mode raises when its model did not run (no silent fallback).
"""
from __future__ import annotations

import logging
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path

import numpy as np

from .lyrics import parse_lyrics
from .synthsong import ROBUST, VARIANTS, SynthSong, ctc_like_words, make_song, suno_like_words

MODES = ("stem", "mix", "suno", "suno-mix", "ctc", "ctc-mix")
REAL_MODES = ("sep", "sep-ctc", "real-ctc", "real-ctc-mix")
ALL_MODES = MODES + REAL_MODES
# which vocal signal a mode analyses: true stem, real separated stem, or the full mix
_SOURCE = {"stem": "true", "suno": "true", "ctc": "true", "real-ctc": "true", "sep": "sep", "sep-ctc": "sep"}
_REAL_CTC = ("sep-ctc", "real-ctc", "real-ctc-mix")

log = logging.getLogger(__name__)


class ModelNotRun(RuntimeError):
    """A real-model bench mode could not run its model (not installed / failed)."""


@dataclass
class Result:
    variant: str
    mode: str
    words: int
    mean_err: float
    median_err: float
    within_100: float
    within_200: float
    pitch_hit: float  # % of sung (vowel) frames covered by a note with the exact true semitone
    pc_hit: float  # same, octave-agnostic (UltraStar scoring)
    f0_rpa: float  # raw pitch accuracy of the f0 track on sung frames (50 cents)
    f0_fa: float  # % of non-singing frames the f0 track calls voiced
    seconds: float
    f0_engine: str = ""
    aligner: str = ""
    sep_seconds: float = 0.0  # real separation time (once per variant, shared by sep modes)
    ctc_seconds: float = 0.0  # real MMS CTC time

    def md(self) -> str:
        return (f"| {self.variant} | {self.mode} | {self.words} | {self.mean_err:.3f} | {self.median_err:.3f} | "
                f"{self.within_100:.1f} | {self.within_200:.1f} | {self.pitch_hit:.1f} | {self.pc_hit:.1f} | "
                f"{self.f0_rpa:.1f} | {self.f0_fa:.1f} | {self.f0_engine} | {self.aligner} | {self.sep_seconds:.0f} | "
                f"{self.ctc_seconds:.0f} | {self.seconds:.1f} |")

    def row(self) -> str:
        return (f"{self.variant:<15} {self.mode:<9} {self.words:>5} {self.mean_err:>8.3f} {self.median_err:>8.3f} "
                f"{self.within_100:>6.1f} {self.within_200:>6.1f} {self.pitch_hit:>6.1f} {self.pc_hit:>6.1f} "
                f"{self.f0_rpa:>6.1f} {self.f0_fa:>6.1f} {self.seconds:>6.1f}")


MD_HEADER = ("| variant | mode | words | mean s | median s | <0.1 s % | <0.2 s % | pitch % | pc % | f0 RPA % | f0 FA % "
             "| f0 | aligner | sep s | ctc s | total s |\n" + "|---" * 16 + "|")

HEADER = (f"{'variant':<15} {'mode':<9} {'words':>5} {'mean_s':>8} {'med_s':>8} {'<0.1s':>6} {'<0.2s':>6} "
          f"{'pitch':>6} {'pc':>6} {'f0rpa':>6} {'f0fa':>6} {'sec':>6}")


def _truth_frames(song: SynthSong, hop: float, n: int):
    midi = np.full(n, np.nan)
    sung = np.zeros(n, bool)
    for s in song.syllables:
        a, b = int(np.ceil((s.vowel_start + 0.06) / hop)), int((s.end - 0.03) / hop)
        if b > a:
            midi[a:min(b, n)] = s.midi
    for s in song.syllables:
        sung[int(s.start / hop):min(n, int((s.end + 0.3) / hop))] = True  # + reverb tail
    for a, b in song.adlibs:
        sung[int(a / hop):min(n, int((b + 0.3) / hop))] = True
    return midi, sung


def separate_song(song: SynthSong, cache: dict | None = None) -> tuple[np.ndarray, float, str]:
    """Real vocal separation of the synthetic mix -> (mono vocals at song.sr, seconds, model)."""
    if cache is not None and "sep" in cache:
        return cache["sep"]
    from .audio import load_audio, resample, save_wav
    from .separate import separate, separator_available

    if not separator_available():
        raise ModelNotRun("audio-separator / torch not installed (uv sync --extra separation)")
    t0 = time.time()
    with tempfile.TemporaryDirectory(prefix="kbench-") as td:
        mix = Path(td) / "mix.wav"
        save_wav(mix, song.mix, song.sr)
        v, _i, model = separate(mix, Path(td) / "stems")
        if v is None:
            raise ModelNotRun("vocal separation failed with every model (see the log)")
        voc, vsr = load_audio(v)
    if vsr != song.sr:
        voc = resample(voc, vsr, song.sr)
    n = len(song.mix)
    voc = np.pad(voc, (0, max(0, n - len(voc))))[:n].astype(np.float32)
    out = (voc, time.time() - t0, model)
    if cache is not None:
        cache["sep"] = out
    return out


def run_one(song: SynthSong, mode: str, f0_cache: dict | None = None) -> Result:
    from .pipeline import analyze, vocal_f0, vocal_signal

    t0 = time.time()
    source = _SOURCE.get(mode, "mix")
    separated = source != "mix"
    sep_secs = 0.0
    if source == "sep":
        raw, sep_secs, _model = separate_song(song, f0_cache)
    else:
        raw = song.vocals if separated else song.mix
    key = (song.variant.name, source)
    if f0_cache is not None and key in f0_cache:
        f0, audio, sr = f0_cache[key]
    else:
        audio, sr = vocal_signal(raw, song.sr, separated)
        f0 = vocal_f0(audio, sr, separated, song.duration)
        if f0_cache is not None:
            f0_cache[key] = (f0, audio, sr)
    lyrics = parse_lyrics(song.lyrics)
    suno = suno_like_words(song, offset=0.15) if mode.startswith("suno") else None
    ctc = ctc_like_words(song, offset=0.12) if mode.startswith("ctc") else None
    real_ctc = mode in _REAL_CTC
    if real_ctc:
        from .align import ctc_available

        if not ctc_available():
            raise ModelNotRun("torch / transformers not installed (uv sync --extra align)")
    warnings: list[str] = []
    steps: list[str] = []
    tc = time.time()
    if real_ctc:
        from .align import align_ctc

        try:  # run the model here (not inside analyze) so the raw output can be logged next to the refined one
            ctc = align_ctc(raw, song.sr, lyrics)
        except Exception as e:
            raise ModelNotRun(f"MMS CTC aligner failed: {e}") from e
    res = analyze(f0, lyrics, song.variant.lang, song.duration, audio, sr, suno_words=suno, ctc_words=ctc,
                  separated=separated, allow_ctc=False, warnings=warnings, steps=steps)
    ctc_secs = time.time() - tc if real_ctc else 0.0
    if real_ctc and DIAG:
        _diag(song, mode, lyrics, ctc, res, f0, audio, sr, separated, steps)
    if real_ctc and res.align_detail != "mms-ctc":
        raise ModelNotRun(f"MMS CTC aligner did not run ({res.align_detail}): {'; '.join(warnings)}")
    secs = time.time() - t0
    truth = song.truth_for_written()
    errs = np.array([abs(p.start - t.start) for p, t in zip(res.words, truth) if t is not None])
    unsung = [p for p, t in zip(res.words, truth) if t is None]
    hop = f0.hop
    n = int(np.ceil(song.duration / hop))
    tm, sung = _truth_frames(song, hop, n)
    chart = np.full(n, np.nan)
    for nt in res.notes:
        chart[int(round(nt.start / hop)):min(n, int(round(nt.end / hop)))] = round(nt.midi)
    ev = ~np.isnan(tm)
    hit = np.mean(chart[ev] == tm[ev]) * 100
    pc = np.mean(np.mod(chart[ev] - tm[ev], 12) == 0) * 100
    fm = f0.midi()[:n]
    if len(fm) < n:
        fm = np.concatenate([fm, np.full(n - len(fm), np.nan)])
    rpa = np.mean(np.abs(fm[ev] - tm[ev]) <= 0.5) * 100
    fa = np.mean(~np.isnan(fm[~sung])) * 100
    r = Result(song.variant.name, mode, len(errs), float(errs.mean()), float(np.median(errs)),
               float(np.mean(errs <= 0.1) * 100), float(np.mean(errs <= 0.2) * 100), float(hit), float(pc),
               float(rpa), float(fa), secs, f0.engine, res.align_detail, sep_secs, ctc_secs)
    r.unsung_conf = max((p.confidence for p in unsung), default=None)  # type: ignore[attr-defined]
    r.analysis = res  # type: ignore[attr-defined]
    return r


DIAG = True


def _diag(song: SynthSong, mode: str, lyrics, ctc, res, f0, audio, sr, separated, steps) -> None:
    """One compact JSON line per real-CTC run (stderr -> job log): per word truth start, raw CTC start/end/conf,
    refined start and the pure onset aligner's start on the same audio. Synthetic songs only."""
    import json
    import sys

    from .align import OnsetAlignParams, align_onsets
    from .pipeline import MIX_ALIGN_PARAMS, _features

    feats = _features(audio, sr, f0, separated)
    ons = align_onsets(lyrics, song.variant.lang, song.duration, f0.hop, f0.voiced, feats.onset, feats.energy_db,
                       f0.hz, OnsetAlignParams() if separated else MIX_ALIGN_PARAMS)
    truth = song.truth_for_written()
    r3 = lambda x: round(float(x), 3)  # noqa: E731
    d = {"diag": 1, "variant": song.variant.name, "mode": mode, "steps": steps,
         "w": [[w.word, w.line, None if t is None else r3(t.start), r3(c.start), r3(c.end), r3(c.confidence),
                r3(r.start), round(float(r.confidence), 2), r3(o.start) if ons else None]
               for w, t, c, r, o in zip(res.words, truth, ctc, res.words, ons or res.words)]}
    print("KDIAG " + json.dumps(d, separators=(",", ":")), file=sys.stderr, flush=True)


_AVG = ("mean_err", "median_err", "within_100", "within_200", "pitch_hit", "pc_hit", "f0_rpa", "f0_fa", "seconds")


def run(variants=None, modes=MODES, out=print, errors: list | None = None) -> list[Result]:
    """Run every mode on every variant. A real-model mode that cannot run is reported in `errors`
    (list of (variant, mode, message)) and skipped when `errors` is given; otherwise it raises."""
    variants = list(variants or VARIANTS)
    results = []
    out(HEADER)
    for v in variants:
        song = make_song(ROBUST.get(v, v) if isinstance(v, str) else v)
        cache: dict = {}
        for m in modes:
            try:
                r = run_one(song, m, cache)
            except ModelNotRun as e:
                if errors is None:
                    raise
                errors.append((song.variant.name, m, str(e)))
                out(f"{song.variant.name:<15} {m:<9} FAILED: {e}")
                continue
            results.append(r)
            out(r.row())
    for m in modes:
        rs = [r for r in results if r.mode == m]
        if len(rs) > 1:
            out(mean_result(rs, m).row())
    return results


def mean_result(rs: list[Result], mode: str) -> Result:
    avg = Result("MEAN", mode, sum(r.words for r in rs), *[float(np.mean([getattr(r, f) for r in rs])) for f in _AVG])
    avg.f0_engine = "/".join(sorted({r.f0_engine for r in rs}))
    avg.aligner = "/".join(sorted({r.aligner for r in rs}))
    avg.sep_seconds = float(np.mean([r.sep_seconds for r in rs]))
    avg.ctc_seconds = float(np.mean([r.ctc_seconds for r in rs]))
    return avg


def markdown(results: list[Result], modes, errors=(), title: str = "") -> str:
    lines = [f"### {title}", ""] if title else []
    lines.append(MD_HEADER)
    lines += [r.md() for r in results]
    for m in modes:
        rs = [r for r in results if r.mode == m]
        if len(rs) > 1:
            lines.append(mean_result(rs, m).md().replace("| MEAN |", "| **MEAN** |"))
    for v, m, e in errors:
        lines.append(f"| {v} | {m} | FAILED: {e} |" + " |" * 13)
    return "\n".join(lines) + "\n"


def add_args(p) -> None:
    p.add_argument("--variant", action="append", choices=list(VARIANTS) + list(ROBUST))
    p.add_argument("--robust", action="store_true", help="the robustness songs (long intro, unsung lines, repeats)")
    p.add_argument("--mode", action="append", choices=list(ALL_MODES))
    p.add_argument("--real", action="store_true", help="the real-model modes (separation + MMS CTC): " + ", ".join(REAL_MODES))
    p.add_argument("--markdown", help="append a markdown results table to this file (e.g. $GITHUB_STEP_SUMMARY)")
    p.add_argument("--title", default="", help="heading of the markdown table")
    p.add_argument("--strict", action="store_true", help="exit 1 when a real-model mode could not run")


def run_args(a) -> int:
    modes = tuple(a.mode or (REAL_MODES if a.real else MODES))
    errors: list = []
    results = run(a.variant or (list(ROBUST) if a.robust else None), modes, errors=errors)
    if a.markdown:
        with open(a.markdown, "a", encoding="utf-8") as f:
            f.write(markdown(results, modes, errors, a.title) + "\n")
    for v, m, e in errors:
        log.error("bench %s/%s: %s", v, m, e)
    return 1 if errors and a.strict else 0


def main(argv=None) -> int:
    import argparse

    p = argparse.ArgumentParser(prog="karaokey-analyzer bench")
    add_args(p)
    return run_args(p.parse_args(argv))


# ------------------------------------------------------------------ end-to-end import on a synthetic song


def write_synth(variant: str, out_dir: Path | str) -> dict:
    """Write a synthetic song for `import`: mix.wav, vocals.wav, lyrics.txt and truth.json (one entry per written
    word: {"word", "start", "end"} or null for an unsung line's word)."""
    import json

    from .audio import save_wav

    song = make_song(ROBUST.get(variant, variant))
    d = Path(out_dir)
    d.mkdir(parents=True, exist_ok=True)
    save_wav(d / "mix.wav", song.mix, song.sr)
    save_wav(d / "vocals.wav", song.vocals, song.sr)
    (d / "lyrics.txt").write_text(song.lyrics, encoding="utf-8", newline="\n")
    truth = [None if t is None else {"word": t.word, "start": round(t.start, 4), "end": round(t.end, 4)}
             for t in song.truth_for_written()]
    (d / "truth.json").write_text(json.dumps({"variant": song.variant.name, "lang": song.variant.lang,
                                              "durationSec": song.duration, "words": truth}), encoding="utf-8")
    return {"dir": str(d), "variant": song.variant.name, "durationSec": round(song.duration, 2), "words": len(truth)}


def score_import(analysis_json: Path | str, truth_json: Path | str) -> dict:
    """Word-start accuracy of an imported song's analysis.json against write_synth's truth.json."""
    import json

    a = json.loads(Path(analysis_json).read_text(encoding="utf-8"))
    t = json.loads(Path(truth_json).read_text(encoding="utf-8"))
    pairs = [(w["start"], tw["start"]) for w, tw in zip(a["words"], t["words"]) if tw is not None]
    errs = np.array([abs(p - q) for p, q in pairs]) if pairs else np.array([np.nan])
    return {"variant": t.get("variant"), "words": len(pairs), "analysisWords": len(a["words"]),
            "truthWords": len(t["words"]), "meanErr": round(float(errs.mean()), 3),
            "medianErr": round(float(np.median(errs)), 3), "within100": round(float(np.mean(errs <= 0.1) * 100), 1),
            "within200": round(float(np.mean(errs <= 0.2) * 100), 1), "separation": a.get("separation"),
            "alignmentDetail": a.get("alignmentDetail"), "f0Engine": a.get("f0Engine"), "steps": a.get("steps")}


def word_error_rate(reference: str, hypothesis: str) -> dict:
    """WER between two lyrics texts: section tags ([Chorus]) and punctuation ignored, case-folded, apostrophes kept.
    Returns {wer, ref, sub, del, ins}."""
    import re

    def words(t: str) -> list[str]:
        t = re.sub(r"\[[^\]]*\]", " ", t)
        return re.findall(r"[\w']+", t.lower().replace("’", "'"))

    r, h = words(reference), words(hypothesis)
    n, m = len(r), len(h)
    # edit-distance table with back-pointers for the error kinds
    d = np.zeros((n + 1, m + 1), np.int32)
    d[:, 0] = np.arange(n + 1)
    d[0, :] = np.arange(m + 1)
    for i in range(1, n + 1):
        for j in range(1, m + 1):
            d[i, j] = min(d[i - 1, j] + 1, d[i, j - 1] + 1, d[i - 1, j - 1] + (r[i - 1] != h[j - 1]))
    i, j, sub, dele, ins = n, m, 0, 0, 0
    while i > 0 or j > 0:
        if i > 0 and j > 0 and d[i, j] == d[i - 1, j - 1] + (r[i - 1] != h[j - 1]):
            sub += r[i - 1] != h[j - 1]
            i, j = i - 1, j - 1
        elif i > 0 and d[i, j] == d[i - 1, j] + 1:
            dele += 1
            i -= 1
        else:
            ins += 1
            j -= 1
    return {"wer": round(float(d[n, m]) / max(1, n), 4), "ref": n, "sub": int(sub), "del": dele, "ins": ins}
