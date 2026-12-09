"""Lyrics transcription (no lyrics given): phrase cutting, text clean-up, stanza / chorus tags, and the import path
with a stand-in for the Qwen3-ASR model (the real model runs in the Windows CI workflow)."""
import json
from pathlib import Path

import numpy as np
import pytest
from scipy import signal

import synth
from karaokey_analyzer import transcribe as tr
from karaokey_analyzer.pipeline import ImportError_, import_song
from karaokey_analyzer.util import Job

LINES = ["Hello my friend tonight", "We sing together", "Shining light forever", "Never let it go"]


def _env(spans, total=20.0, hop=0.01, floor=-60.0):
    e = np.full(int(total / hop), floor)
    for a, b in spans:
        e[int(a / hop):int(b / hop)] = -3.0
    return e


def test_phrase_segments_cut_at_pauses_and_close_breaths():
    e = _env([(1.0, 3.0), (3.15, 4.0), (5.0, 7.5), (7.6, 7.7), (12.0, 14.0)])
    segs = tr.phrase_segments(e, 0.01)
    # 3.0-3.15 is a breath (closed), 7.6-7.7 a blip joined to its neighbour; 4.0-5.0 and 7.7-12 are line breaks
    assert [(round(a, 1), round(b, 1)) for a, b in segs] == [(1.0, 4.0), (5.0, 7.7), (12.0, 14.0)]


def test_phrase_segments_split_long_phrases_at_the_quietest_point():
    e = _env([(1.0, 20.0)], total=22.0)
    e[int(9.0 / 0.01):int(9.2 / 0.01)] = -25.0  # a dip, still above the singing floor
    segs = tr.phrase_segments(e, 0.01)
    assert len(segs) == 2 and all(b - a <= tr.MAX_PHRASE for a, b in segs)
    assert abs(segs[0][1] - 9.1) < 0.2


def test_phrase_segments_mix_floor_is_higher():
    e = _env([(1.0, 3.0)], floor=-25.0)
    stem = tr.phrase_segments(e, 0.01, separated=True)  # -25 dB counts as singing on a stem: all of it, in even parts
    assert stem[0][0] == 0.0 and stem[-1][1] == 20.0 and len(stem) == 2
    assert [(round(a, 1), round(b, 1)) for a, b in tr.phrase_segments(e, 0.01, separated=False)] == [(1.0, 3.0)]


def test_clean_and_noise():
    assert tr.clean_line('  "Hello, my friend tonight."  ') == "Hello, my friend tonight"
    assert tr.clean_line("♪ la la love ♪") == "la la love"
    assert tr.is_noise("") and tr.is_noise("Oh, oh.") and tr.is_noise("Thank you for watching!")
    assert tr.is_noise("Dziękuję za uwagę")
    assert not tr.is_noise("Oh my love") and not tr.is_noise("Yeah yeah yeah yeah")


def test_dedupe_loops():
    assert tr.dedupe_loops("go go go go go go go go home") == "go go go go home"
    assert tr.dedupe_loops("na na na") == "na na na"
    assert tr.dedupe_loops("I love you I love you I love you I love you I love you I love you") == \
        "I love you I love you I love you I love you"


def test_split_long_prefers_commas_near_the_middle():
    t = "I was walking down the street, the night was young and so was I tonight"
    assert tr.split_long(t) == ["I was walking down the street", "the night was young and so was I tonight"]
    assert tr.split_long("one two three") == ["one two three"]
    parts = tr.split_long(" ".join(f"w{i}" for i in range(30)))
    assert all(len(p.split()) <= tr.MAX_LINE_WORDS for p in parts) and sum(len(p.split()) for p in parts) == 30


def test_build_lyrics_tags_repeated_stanzas_as_chorus():
    P = tr.Phrase
    ph = [P(1, 3, "Walking alone"), P(3.5, 5, "in the city"),
          P(9, 11, "Shine on me"), P(11.5, 13, "shine on tonight"),
          P(18, 20, "Second verse here"), P(20.5, 22, "with new words"),
          P(26, 28, "Shine on me"), P(28.5, 30, "shine on tonight!")]
    text, lines = tr.build_lyrics(ph)
    assert text.split("\n\n")[0] == "[Verse 1]\nWalking alone\nin the city"
    assert "[Chorus]\nShine on me\nshine on tonight\n" in text
    assert "[Verse 2]\nSecond verse here" in text
    assert text.count("[Chorus]") == 2
    assert [l["section"] for l in lines] == ["Verse 1"] * 2 + ["Chorus"] * 2 + ["Verse 2"] * 2 + ["Chorus"] * 2
    from karaokey_analyzer.lyrics import parse_lyrics

    assert [ln.section for ln in parse_lyrics(text).lines if ln.section] == ["Verse 1", "Chorus", "Verse 2", "Chorus"]


class FakeASR:
    """Stands in for QwenASR: finds each clip in the song by cross-correlation and returns that line's text."""

    def __init__(self, audio16, starts, texts, lang="English"):
        self.audio, self.starts, self.texts, self.lang = audio16, starts, texts, lang
        self.calls = []

    def run(self, clips, languages, prompt=None):
        self.calls.append(list(languages))
        out = []
        for c in clips:
            n = min(len(c), 8000)
            x = signal.correlate(self.audio, c[:n], mode="valid", method="fft")
            energy = np.convolve(self.audio.astype(np.float64) ** 2, np.ones(n), mode="valid")
            t = int(np.argmax(x / np.sqrt(energy + 1e-9))) / 16000
            i = int(np.argmin([abs(t - s) for s in self.starts]))
            out.append({"language": self.lang if languages[0] is None else languages[0],
                        "transcription": self.texts[i]})
        return out


def _synth16():
    from karaokey_analyzer.audio import resample

    audio, truth = synth.synth()
    starts = []
    for li in range(4):
        starts.append(min(s for l, _, _, s, _ in truth if l == li))
    return resample(audio, synth.SR, 16000), audio, starts


def test_transcribe_with_a_stand_in_model():
    a16, audio, starts = _synth16()
    fake = FakeASR(a16, starts, [x + "." for x in LINES[:3]] + ["Never let it go, oh oh oh oh oh oh oh oh"])
    t = tr.transcribe(audio, synth.SR, separated=True, engine=fake)
    assert t.language == "en"
    assert [l["text"] for l in t.lines] == LINES[:3] + ["Never let it go, oh oh oh oh"]
    assert t.lyrics.startswith("[Verse 1]\nHello my friend tonight\n")
    # language probe (auto) then every other phrase forced to the detected language
    assert fake.calls[0] == [None] * 4 and all(c == ["English"] * len(c) for c in fake.calls[1:])
    assert all(abs(l["start"] - s) < 0.3 for l, s in zip(t.lines, starts))


def test_transcribe_forced_polish_never_probes():
    a16, audio, starts = _synth16()
    fake = FakeASR(a16, starts, ["Witaj mój przyjacielu", "Śpiewamy razem", "Świeci światło", "Nigdy nie puszczaj"])
    t = tr.transcribe(audio, synth.SR, language="pl", engine=fake)
    assert t.language == "pl" and all(c == ["Polish"] * len(c) for c in fake.calls)
    assert "Śpiewamy razem" in t.lyrics


def test_transcribe_drops_hallucinated_and_empty_phrases():
    a16, audio, starts = _synth16()
    fake = FakeASR(a16, starts, ["Hello my friend tonight", "", "Thanks for watching!", "Oh."])
    t = tr.transcribe(audio, synth.SR, language="en", engine=fake)
    assert [l["text"] for l in t.lines] == ["Hello my friend tonight"]


def test_model_choice(monkeypatch, tmp_path):
    monkeypatch.delenv("KARAOKEY_ASR_MODEL", raising=False)
    assert tr.model_name() == tr.DEFAULT_MODEL
    assert tr.model_name("qwen3-asr-0.6b") == "qwen3-asr-0.6b"
    d = tr.asr_model_dir(tr.FAST_MODEL)
    d.mkdir(parents=True, exist_ok=True)
    (d / "config.json").write_text("{}")
    (d / "model.safetensors").write_bytes(b"x")
    try:
        # the small model is there and the big one is not: never start a 4 GB download mid-import
        assert tr.model_name() == tr.FAST_MODEL
        assert tr.model_name(quality="fast") == tr.FAST_MODEL
        monkeypatch.setenv("KARAOKEY_ASR_MODEL", "qwen3-asr-1.7b")
        assert tr.model_name() == tr.DEFAULT_MODEL
    finally:
        import shutil

        shutil.rmtree(d)


def _fake_get(fake):
    return classmethod(lambda cls, name, job=None: fake)


def test_import_without_lyrics_transcribes(tmp_path, monkeypatch, synth_song):
    monkeypatch.setenv("KARAOKEY_ALIGN", "fallback")
    d, _ = synth_song
    a16, _audio, starts = _synth16()
    fake = FakeASR(a16, starts, LINES)
    monkeypatch.setattr(tr.QwenASR, "get", _fake_get(fake))
    monkeypatch.setattr(tr, "transcribe_available", lambda: True)
    events = []
    res = import_song({"jobId": "tx", "libraryDir": str(tmp_path / "lib"), "audioPath": str(d / "song.wav"),
                       "vocalsPath": str(d / "vocals.wav"), "title": "Heard", "artist": "Synth"}, Job("tx", events.append))
    song = Path(res["songDir"])
    assert res["lyricsSource"] == "transcribed" and res["status"] == "needs-review" and res["language"] == "en"
    assert any("transcribed automatically" in w for w in res["warnings"])
    assert any(s.startswith("transcribe:qwen3-asr") for s in res["steps"])
    assert (song / "lyrics.txt").read_text(encoding="utf-8").splitlines()[1] == "Hello my friend tonight"
    a = json.loads((song / "analysis.json").read_text(encoding="utf-8"))
    assert a["lyricsSource"] == "transcribed"
    assert [w["word"] for w in a["words"]][:4] == ["Hello", "my", "friend", "tonight"]
    assert json.loads((song / "meta.json").read_text())["lyricsSource"] == "transcribed"
    assert "transcribe" in {e["stage"] for e in events}
    prog = [e["progress"] for e in events]
    assert prog == sorted(prog)
    # second import: the transcript comes from the cache (the model is not called again)
    n = len(fake.calls)
    res2 = import_song({"libraryDir": str(tmp_path / "lib"), "audioPath": str(d / "song.wav"),
                        "vocalsPath": str(d / "vocals.wav"), "title": "Heard", "artist": "Synth"})
    assert len(fake.calls) == n and any(s.startswith("transcribe:cached") for s in res2["steps"])


def test_import_with_lyrics_does_not_transcribe(tmp_path, monkeypatch, synth_song):
    monkeypatch.setenv("KARAOKEY_ALIGN", "fallback")
    d, _ = synth_song

    def boom(*a, **k):
        raise AssertionError("must not transcribe")

    monkeypatch.setattr(tr, "transcribe", boom)
    res = import_song({"libraryDir": str(tmp_path), "audioPath": str(d / "song.wav"), "vocalsPath": str(d / "vocals.wav"),
                       "lyrics": synth.LYRICS})
    assert res["lyricsSource"] == "provided"


def test_import_instrumental_without_lyrics_fails_clearly(tmp_path, monkeypatch, synth_song):
    d, _ = synth_song
    a16, _audio, starts = _synth16()
    monkeypatch.setattr(tr.QwenASR, "get", _fake_get(FakeASR(a16, starts, ["", "", "", ""])))
    monkeypatch.setattr(tr, "transcribe_available", lambda: True)
    with pytest.raises(ImportError_, match="couldn't hear any sung words"):
        import_song({"libraryDir": str(tmp_path), "audioPath": str(d / "song.wav"), "vocalsPath": str(d / "vocals.wav")})


def test_import_without_lyrics_or_model_explains(tmp_path, monkeypatch, synth_song):
    d, _ = synth_song
    monkeypatch.setattr(tr, "transcribe_available", lambda: False)
    with pytest.raises(ImportError_, match="paste the song's lyrics"):
        import_song({"libraryDir": str(tmp_path), "audioPath": str(d / "song.wav"), "vocalsPath": str(d / "vocals.wav")})


def test_word_error_rate():
    from karaokey_analyzer.bench import word_error_rate

    assert word_error_rate("[Chorus]\nSing it loud!", "sing it LOUD")["wer"] == 0.0
    r = word_error_rate("we will dance until the day", "we dance until a day now")
    assert (r["sub"], r["del"], r["ins"], r["ref"]) == (1, 1, 1, 6) and r["wer"] == 0.5
