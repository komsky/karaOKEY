"""Timing/pitch benchmark on synthetic songs with ground truth (`karaokey-analyzer bench`).

Modes:
  stem      vocal stem given (= perfect separation), no forced-alignment model (fallback aligner)
  mix       full mix only, no separation and no model (worst case)
  suno      vocal stem + Suno-like aligned words (jitter, global offset, ~12% bad words with low p_align)
  suno-mix  full mix + Suno-like aligned words
  ctc       vocal stem + simulated MMS CTC output (order right, jittered/late/collapsed words, +120 ms bias)
  ctc-mix   full mix + simulated CTC output
"""
from __future__ import annotations

import time
from dataclasses import dataclass

import numpy as np

from .lyrics import parse_lyrics
from .synthsong import ROBUST, VARIANTS, SynthSong, ctc_like_words, make_song, suno_like_words

MODES = ("stem", "mix", "suno", "suno-mix", "ctc", "ctc-mix")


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

    def row(self) -> str:
        return (f"{self.variant:<15} {self.mode:<9} {self.words:>5} {self.mean_err:>8.3f} {self.median_err:>8.3f} "
                f"{self.within_100:>6.1f} {self.within_200:>6.1f} {self.pitch_hit:>6.1f} {self.pc_hit:>6.1f} "
                f"{self.f0_rpa:>6.1f} {self.f0_fa:>6.1f} {self.seconds:>6.1f}")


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


def run_one(song: SynthSong, mode: str, f0_cache: dict | None = None) -> Result:
    from .pipeline import analyze, vocal_f0, vocal_signal

    t0 = time.time()
    separated = mode in ("stem", "suno", "ctc")
    key = (song.variant.name, separated)
    if f0_cache is not None and key in f0_cache:
        f0, audio, sr = f0_cache[key]
    else:
        audio, sr = vocal_signal(song.vocals if separated else song.mix, song.sr, separated)
        f0 = vocal_f0(audio, sr, separated, song.duration)
        if f0_cache is not None:
            f0_cache[key] = (f0, audio, sr)
    lyrics = parse_lyrics(song.lyrics)
    suno = suno_like_words(song, offset=0.15) if mode.startswith("suno") else None
    ctc = ctc_like_words(song, offset=0.12) if mode.startswith("ctc") else None
    res = analyze(f0, lyrics, song.variant.lang, song.duration, audio, sr, suno_words=suno, ctc_words=ctc,
                  separated=separated, allow_ctc=False)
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
               float(rpa), float(fa), secs)
    r.unsung_conf = max((p.confidence for p in unsung), default=None)  # type: ignore[attr-defined]
    r.analysis = res  # type: ignore[attr-defined]
    return r


def run(variants=None, modes=MODES, out=print) -> list[Result]:
    variants = list(variants or VARIANTS)
    results = []
    out(HEADER)
    for v in variants:
        song = make_song(ROBUST.get(v, v) if isinstance(v, str) else v)
        cache: dict = {}
        for m in modes:
            r = run_one(song, m, cache)
            results.append(r)
            out(r.row())
    if len(results) > 1:
        for m in modes:
            rs = [r for r in results if r.mode == m]
            if rs:
                avg = Result("MEAN", m, sum(r.words for r in rs), *[float(np.mean([getattr(r, f) for r in rs])) for f in
                             ("mean_err", "median_err", "within_100", "within_200", "pitch_hit", "pc_hit", "f0_rpa", "f0_fa", "seconds")])
                out(avg.row())
    return results


def main(argv=None) -> int:
    import argparse

    p = argparse.ArgumentParser(prog="karaokey-analyzer bench")
    p.add_argument("--variant", action="append", choices=list(VARIANTS) + list(ROBUST))
    p.add_argument("--robust", action="store_true", help="the robustness songs (long intro, unsung lines, repeats)")
    p.add_argument("--mode", action="append", choices=list(MODES))
    a = p.parse_args(argv)
    run(a.variant or (list(ROBUST) if a.robust else None), tuple(a.mode or MODES))
    return 0
