"""Timing/pitch regression thresholds on the synthetic benchmark songs (see `karaokey-analyzer bench`).

Numbers reached when these were written (mean of the 3 variants, % of words starting within 0.2 s):
stem 92.6, mix 60.7, suno 99.7, suno-mix 96.0 (before: 15.3, 0.6, 83.9, 78.8). Thresholds leave some slack.
Simulated MMS CTC output through `refine_alignment` (round 3): ctc 94.8, ctc-mix 86.4 (raw CTC: 85.9, 82.8;
mean error 0.177 -> 0.041 s and 0.178 -> 0.090 s)."""
import time

import numpy as np
import pytest

from karaokey_analyzer import bench
from karaokey_analyzer.synthsong import VARIANTS, Variant, make_song

pytestmark = pytest.mark.filterwarnings("ignore::RuntimeWarning")


@pytest.fixture(scope="module")
def results():
    return bench.run(list(VARIANTS), bench.MODES, out=lambda *_: None)


def _mean(results, mode, field):
    return float(np.mean([getattr(r, field) for r in results if r.mode == mode]))


@pytest.mark.parametrize("mode,within_200,max_mean,pitch", [
    ("stem", 88.0, 0.10, 97.0),
    ("mix", 52.0, 0.40, 72.0),
    ("suno", 97.0, 0.05, 97.0),
    ("suno-mix", 92.0, 0.10, 74.0),
    ("ctc", 91.0, 0.06, 97.0),
    ("ctc-mix", 80.0, 0.13, 74.0),
])
def test_benchmark_thresholds(results, mode, within_200, max_mean, pitch):
    assert _mean(results, mode, "within_200") >= within_200
    assert _mean(results, mode, "mean_err") <= max_mean
    assert _mean(results, mode, "pitch_hit") >= pitch


def test_every_variant_stem_and_suno(results):
    for r in results:
        if r.mode == "stem":
            assert r.within_200 >= 80.0, r
        if r.mode == "suno":
            assert r.within_200 >= 95.0 and r.median_err <= 0.05, r  # Suno's 0.15 s offset is synced away


def test_mix_f0_degrades_gracefully(results):
    assert _mean(results, "mix", "f0_rpa") >= 70.0  # raw mix through SwiftF0 was ~62
    assert _mean(results, "mix", "f0_fa") <= 20.0  # pads/bass reported as voice: was ~57%


def test_held_out_3min_song_fast_and_accurate():
    """A 3-minute song the parameters were not tuned on: accurate on the stem, and fast on CPU."""
    song = make_song(Variant("held-out-74", bpm=74, seed=5))
    assert 170 < song.duration < 200
    t0 = time.time()
    r = bench.run_one(song, "stem")
    assert time.time() - t0 < 60
    assert r.within_200 >= 85.0
    t0 = time.time()
    r = bench.run_one(song, "mix")
    assert time.time() - t0 < 60
    assert r.within_200 >= 45.0


def test_synth_ground_truth_consistent():
    s = make_song(Variant("tiny", sections=1, seed=4))
    from karaokey_analyzer.lyrics import parse_lyrics

    ly = parse_lyrics(s.lyrics)
    assert [w for w, _ in ly.flat_words()] == [w.word for w in s.words]
    assert all(a.start < b.start for a, b in zip(s.words, s.words[1:]))
    assert s.adlibs and np.abs(s.mix).max() <= 0.9


def test_refine_alignment_improves_ctc_output(monkeypatch):
    """Any aligner's output passes through pipeline.refine_alignment: offset sync + onset snapping + DP repair."""
    song = make_song(Variant("ctc-short", sections=2, seed=9))
    monkeypatch.setenv("KARAOKEY_REFINE", "0")
    raw = bench.run_one(song, "ctc")
    monkeypatch.setenv("KARAOKEY_REFINE", "1")
    ref = bench.run_one(song, "ctc")
    assert raw.median_err > 0.09  # the simulated aligner's 120 ms bias
    assert ref.median_err < 0.04 and ref.mean_err < 0.6 * raw.mean_err
    assert ref.within_100 >= raw.within_100 + 30


@pytest.fixture(scope="module")
def robust():
    from karaokey_analyzer.synthsong import ROBUST

    out = {}
    for name, v in ROBUST.items():
        song = make_song(v)
        cache: dict = {}
        out[name] = {m: bench.run_one(song, m, cache) for m in ("stem", "mix", "suno", "ctc")}
    return out


def test_long_instrumental_intro_and_outro(robust):
    """30 s intro + 20 s outro with a lead synth in the vocal range: lines don't drift into them."""
    r = robust["long-intro"]
    assert r["stem"].within_200 >= 95 and r["suno"].within_200 >= 95 and r["ctc"].within_200 >= 80
    assert r["mix"].within_200 >= 40  # the usual model-free full-mix accuracy; line starts are right:
    for m in ("stem", "mix"):
        a = r[m].analysis
        starts = {}
        for w in a.words:
            starts.setdefault(w.line, w.start)
        assert min(starts.values()) > 38.5  # first word at 39.2 s, nothing charted in the intro


def test_unsung_lyric_lines(robust):
    """Two written lines the singer skipped: low confidence + freestyle, not squeezed into their neighbours.
    (Before: stem 35.3 %, mix 17.6 % within 0.2 s; the unsung lines pushed every later line one line late.)"""
    r = robust["unsung-line"]
    assert r["stem"].within_200 >= 75 and r["mix"].within_200 >= 45
    assert r["suno"].within_200 >= 95 and r["ctc"].within_200 >= 85
    for m in ("suno", "ctc"):
        assert r[m].unsung_conf <= 0.1, m
        a = r[m].analysis
        unsung = {w.line for w in a.words if w.unsung}
        assert unsung == {2, 12}, (m, unsung)
        assert all(n.kind == "freestyle" for n in a.notes if n.line in unsung)
        assert all(n.kind != "freestyle" for n in a.notes if n.line not in unsung)


def test_repeated_chorus_expanded(robust):
    """Chorus written once with '(x2)' and later as an empty '[Chorus x2]': all 112 sung words are charted
    (the old parser charted 64 words / 12 of 23 lines)."""
    r = robust["repeat-chorus"]
    assert all(x.words == 112 for x in r.values())
    assert r["stem"].within_200 >= 92 and r["suno"].within_200 >= 97 and r["mix"].within_200 >= 65


def test_real_modes_never_fall_back_silently(monkeypatch, tmp_path):
    """Real-model bench modes raise / report when their model cannot run, instead of benchmarking the fallback."""
    from karaokey_analyzer import align, separate

    monkeypatch.setattr(separate, "separator_available", lambda: False)
    monkeypatch.setattr(align, "ctc_available", lambda: False)
    song = make_song(Variant("tiny-real", bpm=120, seed=9, sections=1))
    for mode in bench.REAL_MODES:
        with pytest.raises(bench.ModelNotRun):
            bench.run_one(song, mode, {})
    md = bench.markdown([bench.run_one(song, "stem")], ("stem",), [("tiny-real", "sep", "not installed")], "t")
    assert "| tiny-real | stem |" in md and "FAILED: not installed" in md


def test_synth_import_score_roundtrip(tmp_path):
    import json

    info = bench.write_synth("pl-female-110", tmp_path)
    truth = json.loads((tmp_path / "truth.json").read_text(encoding="utf-8"))
    assert info["words"] == len(truth["words"]) > 20 and (tmp_path / "mix.wav").exists()
    words = [{"start": (w["start"] + 0.05) if w else 0.0} for w in truth["words"]]
    (tmp_path / "analysis.json").write_text(json.dumps({"words": words, "separation": "x"}), encoding="utf-8")
    s = bench.score_import(tmp_path / "analysis.json", tmp_path / "truth.json")
    assert s["within100"] == 100.0 and abs(s["meanErr"] - 0.05) < 1e-3
