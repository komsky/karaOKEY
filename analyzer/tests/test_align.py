import numpy as np
import pytest

from karaokey_analyzer.align import (AlignedWord, align_fallback, align_suno, ctc_viterbi, dp_boundaries,
                                     interpolate_missing, voiced_segments)
from karaokey_analyzer.lyrics import parse_lyrics
from karaokey_analyzer.suno import SunoWord


def test_ctc_viterbi_recovers_spans():
    V, blank = 5, 0
    # frames: blank blank a a blank b b b blank c blank
    seq = [0, 0, 1, 1, 0, 2, 2, 2, 0, 3, 0]
    lp = np.full((len(seq), V), np.log(0.02))
    for t, s in enumerate(seq):
        lp[t, s] = np.log(0.9)
    starts, ends = ctc_viterbi(lp, [1, 2, 3], blank)
    assert starts.tolist() == [2, 5, 9]
    assert ends.tolist() == [4, 8, 10]


def test_ctc_viterbi_repeated_tokens_need_blank():
    lp = np.log(np.full((6, 3), 1 / 3))
    starts, ends = ctc_viterbi(lp, [1, 1], 0)
    assert ends[0] <= starts[1] - 1  # a blank must separate identical tokens
    with pytest.raises(RuntimeError):
        ctc_viterbi(np.log(np.full((2, 3), 1 / 3)), [1, 1], 0)


def test_align_suno_mapping_with_differences():
    ly = parse_lyrics("[Verse]\nHello my dear friend\nShine on")
    sw = [SunoWord("hello", 1.0, 1.4, 0.9, True, "Verse"), SunoWord("my", 1.5, 1.7, 0.9),
          SunoWord("friend", 2.2, 2.5, 0.9), SunoWord("ooh", 3.0, 3.5, 0.9),
          SunoWord("Shine", 4.0, 4.5, 0.2, True), SunoWord("on", 4.6, 5.0, 0.95)]
    lyrics, words = align_suno(ly, sw, 10.0)
    assert [w.word for w in words] == ["Hello", "my", "dear", "friend", "Shine", "on"]
    assert words[0].start == 1.0 and words[3].start == 2.2
    assert 1.7 <= words[2].start < words[2].end <= 2.2 and words[2].confidence <= 0.2  # interpolated
    assert words[4].confidence <= 0.2 and words[4].line == 1


def test_align_suno_without_lyrics_builds_lines():
    sw = [SunoWord("a", 0, 1, 0.9, True, "Verse"), SunoWord("b", 1, 2, 0.9), SunoWord("c", 3, 4, 0.9, True)]
    lyrics, words = align_suno(parse_lyrics(""), sw, 5)
    assert [ln.text for ln in lyrics.lines] == ["a b", "c"]
    assert lyrics.lines[0].section == "Verse" and words[2].line == 1


def test_interpolate_edges():
    ws = [AlignedWord("x", 0, 0, 0.9, 0), AlignedWord("yy", 2.0, 2.5, 0.9, 0), AlignedWord("z", 0, 0, 0.9, 0)]
    interpolate_missing(ws, [False, True, False], 10.0)
    assert ws[0].end <= 2.0 and ws[2].start >= 2.5 and ws[2].end <= 10.0


def test_voiced_segments_and_fallback_lines():
    hop = 0.01
    v = np.zeros(1000, bool)
    v[100:300] = True  # line 1 (2 s)
    v[400:500] = True  # line 2 (1 s)
    v[505:600] = True  # tiny gap merged
    segs = voiced_segments(v, hop)
    assert len(segs) == 2 and segs[1] == pytest.approx((4.0, 6.0))
    ly = parse_lyrics("one two three four\nfive six seven eight")
    words = align_fallback(v, hop, ly, "en", 10.0)
    assert words[0].start == pytest.approx(1.0) and words[3].end == pytest.approx(3.0)
    assert words[4].start == pytest.approx(4.0) and words[-1].end == pytest.approx(6.0)


def test_dp_boundaries_picks_onsets():
    b = dp_boundaries(0.0, 3.0, np.array([1.0, 1.0, 1.0]), np.array([0.5, 0.95, 2.1, 2.6]))
    assert b[0] == 0 and b[-1] == 3.0
    assert b[1] == pytest.approx(0.95) and b[2] == pytest.approx(2.1)


def test_align_ctc_with_fake_emissions(monkeypatch):
    """align_ctc maps CTC token spans back to lyric words (model replaced by synthetic emissions)."""
    from karaokey_analyzer import align as A

    vocab = {"<blank>": 0, "<pad>": 1, "</s>": 2, "<unk>": 3, **{c: i + 4 for i, c in enumerate("abcdefghijklmnopqrstuvwxyz'")}}
    # "Zażółć gęślą" -> folded "zazolc gesla"; word 1 sung at frames 10-40, word 2 at 60-90 (20 ms frames)
    plan = [("zazolc", 10, 40), ("gesla", 60, 90)]
    T, V = 120, len(vocab)
    lp = np.full((T, V), np.log(1e-3))
    lp[:, 0] = np.log(0.9)
    for word, a, b in plan:
        per = (b - a) // len(word)
        for k, ch in enumerate(word):
            for t in range(a + k * per, a + (k + 1) * per - 1):
                lp[t, :] = np.log(1e-3)
                lp[t, vocab[ch]] = np.log(0.9)
    monkeypatch.setattr(A, "ctc_emissions", lambda audio16, job=None: (lp, vocab, 0.02))
    ly = parse_lyrics("Zażółć gęślą 123")
    words = A.align_ctc(np.zeros(16000 * 3, np.float32), 16000, ly)
    assert [w.word for w in words] == ["Zażółć", "gęślą", "123"]
    assert words[0].start == pytest.approx(0.2, abs=0.03)
    assert words[0].end == pytest.approx(words[1].start)  # peaky CTC end extended to the next word
    assert words[1].start == pytest.approx(1.2, abs=0.03)
    assert words[0].confidence > 0.8
    assert words[2].confidence <= 0.2 and words[2].start >= words[1].end  # no letters -> interpolated


def test_flag_doubtful_marks_collapsed_and_backwards_words():
    from karaokey_analyzer.align import AlignedWord
    from karaokey_analyzer.pipeline import flag_doubtful

    ws = [AlignedWord("a", 1.0, 1.4, 0.9, 0), AlignedWord("b", 1.4, 1.42, 0.9, 0),
          AlignedWord("c", 0.5, 1.6, 0.9, 0), AlignedWord("d", 1.7, 2.0, 0.9, 0)]
    flag_doubtful(ws)
    assert [w.confidence for w in ws] == [0.9, 0.3, 0.3, 0.9]
