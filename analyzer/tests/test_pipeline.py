"""End-to-end: synthesized song -> import (vocals given, fallback aligner, swift-f0) -> chart files."""
import json
from pathlib import Path

import numpy as np
import pytest

import synth
from karaokey_analyzer.pipeline import import_song
from karaokey_analyzer.util import Job


def _notes(song_txt: str):
    out = []
    for row in song_txt.splitlines():
        if row[:1] in ":*":
            p = row.split(" ", 4)
            out.append((int(p[1]), int(p[2]), int(p[3]), p[4] if len(p) > 4 else ""))
    return out


def test_import_synth_song(synth_song, tmp_path, monkeypatch):
    monkeypatch.setenv("KARAOKEY_ALIGN", "fallback")
    d, truth = synth_song
    events = []
    lib = tmp_path / "lib"
    res = import_song({"jobId": "t1", "libraryDir": str(lib), "audioPath": str(d / "song.wav"),
                       "vocalsPath": str(d / "vocals.wav"), "lyrics": synth.LYRICS,
                       "title": "Test: Song?", "artist": "Synth"}, Job("t1", events.append))
    song_dir = Path(res["songDir"])
    assert song_dir.name == "Synth - Test Song" == res["songId"]
    assert res["separation"] == "suno-stem"
    for f in ("song.txt", "analysis.json", "meta.json", "cover.jpg", "audio.wav", "vocals.wav"):
        assert (song_dir / f).exists(), f
    stages = [e["stage"] for e in events]
    assert stages[0] == "download" and stages[-1] == "done"
    assert all(e["event"] == "progress" and e["jobId"] == "t1" for e in events)
    prog = [e["progress"] for e in events]
    assert prog == sorted(prog)

    a = json.loads((song_dir / "analysis.json").read_text(encoding="utf-8"))
    assert a["version"] == 1 and len(a["audioHash"]) == 64
    assert a["alignmentSource"] in ("suno", "ctc", "whisperx", "manual")
    assert a["f0"]["hopSec"] == 0.01 and len(a["f0"]["hz"]) == int(np.ceil(a["durationSec"] / 0.01))
    assert [s["name"] for s in a["sections"]] == ["Verse 1", "Chorus"]
    assert [w["word"] for w in a["words"]][:4] == ["Hello", "my", "friend", "tonight"]
    assert all(set(w) == {"word", "start", "end", "confidence", "line"} for w in a["words"])
    assert a["key"] == "C major"
    meta = json.loads((song_dir / "meta.json").read_text())
    assert meta["source"] == "file" and meta["edited"] is False

    txt = (song_dir / "song.txt").read_text(encoding="utf-8")
    assert "#BPM:500" in txt and "#VOCALS:vocals.wav" in txt and "#LANGUAGE:English" in txt
    import re

    assert abs(int(re.search(r"#GAP:(\d+)", txt).group(1)) - 1500) <= 20  # first syllable at 1.5 s
    notes = _notes(txt)
    syl_truth = [(syl, midi, s, e) for _, syl, midi, s, e in truth]
    # every true syllable should be covered by a note at the right pitch around its midpoint
    hits = 0
    for syl, midi, s, e in syl_truth:
        mid_beat = ((s + e) / 2 - 1.5) / 0.03
        n = next((n for n in notes if n[0] <= mid_beat < n[0] + n[1]), None)
        if n and n[2] + 60 == midi:
            hits += 1
    assert hits / len(syl_truth) >= 0.85, hits
    assert txt.count("\n- ") == 3  # 4 lines
    assert any(r.startswith("* ") for r in txt.splitlines())  # some golden notes

    # re-import is served from cache and lands in the same folder
    res2 = import_song({"jobId": "t2", "libraryDir": str(lib), "audioPath": str(d / "song.wav"),
                        "vocalsPath": str(d / "vocals.wav"), "lyrics": synth.LYRICS,
                        "title": "Test: Song?", "artist": "Synth"})
    assert res2["songDir"] == res["songDir"]


def test_import_without_separation_uses_mix(synth_song, tmp_path, monkeypatch):
    monkeypatch.setenv("KARAOKEY_SKIP_SEPARATION", "1")
    d, _ = synth_song
    res = import_song({"libraryDir": str(tmp_path), "audioPath": str(d / "song.wav"), "lyrics": synth.LYRICS})
    assert res["separation"] == "none"
    sd = Path(res["songDir"])
    assert sd.name == "Unknown Artist - song"
    txt = (sd / "song.txt").read_text()
    assert "#VOCALS" not in txt and "#INSTRUMENTAL" not in txt


def test_quick_import_skips_separation_and_reports_steps(synth_song, tmp_path, monkeypatch):
    import shutil
    import time

    from karaokey_analyzer import separate as sep_mod

    calls = []
    d, _ = synth_song

    def fake_separate(audio_path, out_dir, job=None, profile=None):
        calls.append(audio_path)
        out_dir.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(d / "vocals.wav", out_dir / "vocals.wav")
        shutil.copyfile(d / "vocals.wav", out_dir / "instrumental.wav")
        return out_dir / "vocals.wav", out_dir / "instrumental.wav", "fake-roformer"

    monkeypatch.setattr(sep_mod, "separate", fake_separate)
    monkeypatch.setenv("KARAOKEY_ALIGN", "auto")
    t0 = time.time()
    res = import_song({"libraryDir": str(tmp_path / "fast"), "audioPath": str(d / "song.wav"), "lyrics": synth.LYRICS,
                       "quality": "fast"})
    assert time.time() - t0 < 10
    assert not calls and res["quality"] == "fast" and res["separation"] == "none"
    assert "separate:skipped-quick" in res["steps"] and "align:onsets" in res["steps"]
    assert any(s.startswith("f0:") and s.endswith("-enhanced-mix") for s in res["steps"])
    assert not any("separation unavailable" in w or "forced aligner" in w for w in res["warnings"])
    a = json.loads((Path(res["songDir"]) / "analysis.json").read_text())
    assert a["quality"] == "fast" and a["steps"] == res["steps"]

    monkeypatch.setenv("KARAOKEY_ALIGN", "fallback")
    res = import_song({"libraryDir": str(tmp_path / "best"), "audioPath": str(d / "song.wav"), "lyrics": synth.LYRICS})
    assert len(calls) == 1 and res["quality"] == "best" and res["separation"] == "fake-roformer"
    assert res["steps"][0] == "separate:fake-roformer" and res["steps"][-1] == "notes"


def test_import_errors(tmp_path):
    with pytest.raises(Exception, match="sunoUrl or audioPath"):
        import_song({"libraryDir": str(tmp_path)})
    with pytest.raises(Exception, match="not found"):
        import_song({"libraryDir": str(tmp_path), "audioPath": str(tmp_path / "nope.mp3"), "lyrics": "x"})


def test_import_from_suno_mocked(synth_song, tmp_path, monkeypatch):
    """Suno path with mocked HTTP: clip JSON + mp3 + cover + aligned words built from the synth truth."""
    import io

    import requests
    import soundfile as sf
    from PIL import Image

    from test_suno import FakeResp, FakeSession, JWT, UUID
    from karaokey_analyzer import suno

    d, truth = synth_song
    audio, sr = sf.read(str(d / "song.wav"))
    buf = io.BytesIO()
    sf.write(buf, audio, sr, format="MP3")
    img = io.BytesIO()
    Image.new("RGB", (64, 64), (255, 61, 139)).save(img, "PNG")
    # word timings from the truth: group syllables into lyric words
    words_by_line = [ln.split() for ln in ["Hello my friend tonight", "We sing together", "Shining light forever", "Never let it go"]]
    sylls = [(li, s, a, b) for li, s, _, a, b in truth]
    aligned = []
    k = 0
    for li, ws in enumerate(words_by_line):
        for wi, w in enumerate(ws):
            from karaokey_analyzer.syllables import split_word
            n = len(split_word(w, "en"))
            a, b = sylls[k][2], sylls[k + n - 1][3]
            k += n
            prefix = ("[Verse 1]\n" if li == 0 else "[Chorus]\n" if li == 2 else "\n") if wi == 0 else ""
            aligned.append({"word": prefix + w, "start_s": a, "end_s": b, "success": True, "p_align": 0.97})
    clip = {"id": UUID, "title": "Neon Heart", "display_name": "DJ Test", "audio_url": "https://cdn1.suno.ai/x.mp3",
            "image_large_url": "https://cdn2.suno.ai/img.jpeg", "metadata": {"prompt": synth.LYRICS, "tags": "synthpop"}}
    routes = {
        f"{suno.API}/api/clip/{UUID}": FakeResp(200, clip),
        f"{suno.API}/api/gen/{UUID}/aligned_lyrics/v2": FakeResp(200, {"aligned_words": aligned}),
        "https://cdn1.suno.ai/": FakeResp(200, content=buf.getvalue()),
        "https://cdn2.suno.ai/": FakeResp(200, content=img.getvalue()),
    }
    monkeypatch.setattr(requests, "Session", lambda: FakeSession(routes))
    monkeypatch.setenv("KARAOKEY_SKIP_SEPARATION", "1")
    res = import_song({"jobId": "s", "libraryDir": str(tmp_path), "sunoUrl": f"https://suno.com/song/{UUID}",
                       "sunoToken": f"__session={JWT}"})
    sd = Path(res["songDir"])
    assert sd.name == "DJ Test - Neon Heart"
    a = json.loads((sd / "analysis.json").read_text())
    assert a["alignmentSource"] == "suno"
    assert a["words"][0]["start"] == pytest.approx(1.5, abs=0.06)  # Suno time, snapped to the nearest audio onset
    meta = json.loads((sd / "meta.json").read_text())
    assert meta == {**meta, "source": "suno", "sunoId": UUID, "styleTags": "synthpop"}
    assert (sd / "audio.mp3").exists()
    with Image.open(sd / "cover.jpg") as im:
        assert im.format == "JPEG" and im.getpixel((5, 5))[0] > 200
    txt = (sd / "song.txt").read_text()
    assert "#TITLE:Neon Heart" in txt and "#ARTIST:DJ Test" in txt


def test_import_polish_lyrics(synth_song, tmp_path, monkeypatch):
    monkeypatch.setenv("KARAOKEY_ALIGN", "fallback")
    d, _ = synth_song
    ly = "[Zwrotka]\nKocham cię nad życie\nZawsze będę z tobą\n[Refren]\nŚwieci gwiazda nocą\nNie odchodź już"
    res = import_song({"libraryDir": str(tmp_path), "audioPath": str(d / "song.wav"), "vocalsPath": str(d / "vocals.wav"),
                       "lyrics": ly, "title": "Gwiazda", "artist": "Zespół"})
    sd = Path(res["songDir"])
    txt = (sd / "song.txt").read_text(encoding="utf-8")
    assert "#LANGUAGE:Polish" in txt and "ży" in txt
    a = json.loads((sd / "analysis.json").read_text(encoding="utf-8"))
    assert a["language"] == "pl" and [s["name"] for s in a["sections"]] == ["Zwrotka", "Refren"]
    assert txt.count("\n- ") == 3
