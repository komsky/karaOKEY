import numpy as np

from karaokey_analyzer.f0 import F0Track
from karaokey_analyzer.notes import build_notes, estimate_key, NoteOut
from karaokey_analyzer.syllables import Syllable
from karaokey_analyzer.ultrastar import BEAT_SEC, ChartHeader, repitch_text, write_song_txt


def _track(segments, n=600):
    hz = np.zeros(n)
    for a, b, midi in segments:
        hz[a:b] = 440 * 2 ** ((midi - 69) / 12)
    return F0Track(0.01, hz, "test")


def test_notes_pitch_melisma_octave_unvoiced():
    f0 = _track([(0, 50, 60), (50, 100, 62), (100, 150, 64), (150, 200, 64 + 12), (200, 260, 65), (300, 360, 67), (360, 420, 71)])
    syl = [Syllable("Hel", 0.0, 1.0, 0, 0, False, 0.9), Syllable("lo ", 1.0, 1.5, 0, 0, True, 0.9),
           Syllable("world", 1.5, 2.0, 1, 0, True, 0.9), Syllable("x", 2.0, 2.6, 2, 0, True, 0.9),
           Syllable("hm", 2.6, 2.95, 3, 0, True, 0.9), Syllable("la", 3.0, 4.2, 4, 0, True, 0.9)]
    notes, key = build_notes(syl, f0, key_snap=False)
    texts = [n.text for n in notes]
    assert texts[:2] == ["Hel", "~"]  # melisma split 60 -> 62
    assert [n.pitch for n in notes[:2]] == [60, 62]
    world = notes[texts.index("world")]
    assert world.pitch == 64  # octave error fixed
    hm = notes[texts.index("hm")]
    assert hm.pitch == 65 and hm.confidence <= 0.3  # unvoiced -> neighbour pitch
    assert notes[-1].text == "~" and notes[-1].pitch == 71


def test_key_estimate():
    ns = [NoteOut(i, i + 1, m, "a", 0) for i, m in enumerate([60, 62, 64, 65, 67, 69, 71, 72, 67, 64, 60])]
    assert estimate_key(ns)[1] == "C major"


def test_writer_and_repitch():
    notes = [NoteOut(1.0, 1.3, 62, "Hel", 0, word_end=False), NoteOut(1.3, 1.6, 64, "lo", 0, word_end=True),
             NoteOut(1.6, 2.2, 64, "you", 0, kind="golden", word_end=True),
             NoteOut(3.0, 3.5, 60, "Next", 1, word_end=True)]
    txt, gap = write_song_txt(ChartHeader("T", "A", language="English", audio="audio.mp3", vocals="vocals.wav",
                                          instrumental="instrumental.wav", cover="cover.jpg"), notes)
    assert gap == 1000
    rows = txt.splitlines()
    for tag in ("#VERSION:1.2.0", "#MP3:audio.mp3", "#AUDIO:audio.mp3", "#VOCALS:vocals.wav", "#INSTRUMENTAL:instrumental.wav",
                "#COVER:cover.jpg", "#BPM:500", "#GAP:1000", "#CREATOR:KaraOKEY", "#LANGUAGE:English"):
        assert tag in rows
    body = rows[rows.index("#GAP:1000") + 1:]
    assert body == [": 0 10 2 Hel", ": 10 10 4 lo ", "* 20 20 4 you", "- 40", ": 67 16 0 Next", "E"]
    assert abs(BEAT_SEC - 0.03) < 1e-9

    # repitch line 1 only: f0 says 67 there
    def pitch_at(t0, t1, old):
        return 67.0 if t0 >= 2.9 else None
    new, changed = repitch_text(txt, pitch_at, {1})
    assert ": 67 16 7 Next" in new and ": 0 10 2 Hel" in new and changed == 1
