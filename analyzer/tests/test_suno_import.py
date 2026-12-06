"""Suno link + downloaded audio file, token sources, user-facing Suno errors, and token redaction."""
import io
import json
import logging
from pathlib import Path

import pytest
import requests

import synth
from karaokey_analyzer import suno
from karaokey_analyzer.pipeline import import_song
from karaokey_analyzer.suno import (SunoAuthExpired, SunoClient, SunoNoToken, SunoUnreachable, suno_info)
from karaokey_analyzer.util import Job, redact, sha256_file
from test_suno import CLIP, JWT, UUID, FakeResp, FakeSession

UUID2 = "11111111-2222-4333-8444-555555555555"
FORBIDDEN = "https://studio-api.prod.suno.com/api/forbidden"


def _clip(**kw):
    return {**CLIP, "audio_url": FORBIDDEN, "metadata": {**CLIP["metadata"], "prompt": synth.LYRICS}, **kw}


def _no_download(headers):
    raise AssertionError("audio must not be downloaded when the user attached the file")


def _png():
    from PIL import Image

    b = io.BytesIO()
    Image.new("RGB", (32, 32), (61, 224, 255)).save(b, "PNG")
    return b.getvalue()


def _wav_bytes(path: Path) -> bytes:
    return path.read_bytes()


@pytest.fixture
def no_sleep(monkeypatch):
    import time

    monkeypatch.setattr(time, "sleep", lambda s: None)


def test_suno_url_with_audio_path_skips_download(synth_song, tmp_path, monkeypatch):
    """Lyrics/title/artist/cover/style from Suno, audio from the user's file; no token and no audio download."""
    d, _ = synth_song
    routes = {
        f"{suno.API}/api/clip/{UUID}": FakeResp(200, _clip()),
        "https://suno.com/a/api/download/": _no_download,
        "https://cdn1.suno.ai/": _no_download,
        "https://cdn2.suno.ai/": FakeResp(200, content=_png()),
    }
    sess = FakeSession(routes)
    monkeypatch.setattr(requests, "Session", lambda: sess)
    monkeypatch.setenv("KARAOKEY_SKIP_SEPARATION", "1")
    monkeypatch.setenv("KARAOKEY_ALIGN", "fallback")
    user_file = tmp_path / "Neon Heart.wav"
    user_file.write_bytes((d / "song.wav").read_bytes())
    events = []
    res = import_song({"jobId": "u", "libraryDir": str(tmp_path / "lib"), "sunoUrl": f"https://suno.com/song/{UUID}",
                       "audioPath": str(user_file)}, Job("u", events.append))
    sd = Path(res["songDir"])
    assert sd.name == "DJ Test - Neon Heart"
    assert sha256_file(sd / "audio.wav") == sha256_file(user_file)
    meta = json.loads((sd / "meta.json").read_text())
    assert meta["source"] == "suno" and meta["sunoId"] == UUID and meta["styleTags"] == "synthwave, female vocals"
    assert (sd / "cover.jpg").exists()
    assert "#TITLE:Neon Heart" in (sd / "song.txt").read_text()
    assert not any("download/clip" in c[1] or "cdn1" in c[1] for c in sess.calls)
    assert not any(c[2].get("Authorization") for c in sess.calls)


def test_env_token_is_used(monkeypatch):
    monkeypatch.setenv("SUNO_TOKEN", f"__session={JWT}")
    c = SunoClient(None, session=FakeSession({}))
    assert c.has_token and c.jwt == JWT
    assert SunoClient("", session=FakeSession({})).jwt == JWT
    monkeypatch.delenv("SUNO_TOKEN")
    assert not SunoClient(None, session=FakeSession({})).has_token


def test_expired_token_message(tmp_path, no_sleep):
    sess = FakeSession({
        "https://suno.com/a/api/download/": FakeResp(401, {"detail": "Unauthorized"}),
        "https://cdn1.suno.ai/": FakeResp(403),
    })
    c = SunoClient(JWT, session=sess)
    clip = suno.parse_clip_json(_clip(), UUID)
    with pytest.raises(SunoAuthExpired) as ei:
        c.download_audio(clip, tmp_path / "a.mp3")
    msg = str(ei.value)
    assert "expired" in msg and '"Sign in to Suno" in Settings' in msg and "attach the MP3" in msg
    assert JWT not in msg and ei.value.code == "suno-token-expired"


def test_no_token_message(tmp_path):
    sess = FakeSession({"https://cdn1.suno.ai/": FakeResp(403)})
    clip = suno.parse_clip_json(_clip(), UUID)
    with pytest.raises(SunoNoToken) as ei:
        SunoClient(None, session=sess).download_audio(clip, tmp_path / "a.mp3")
    assert "Attach the MP3" in str(ei.value) and ei.value.code == "suno-no-token"
    assert '"Sign in to Suno" in Settings' in str(ei.value) and "paste" not in str(ei.value)


class DownSession(FakeSession):
    def _route(self, method, url, headers):
        self.calls.append((method, url, dict(headers or {})))
        raise requests.ConnectionError(f"Max retries exceeded with url: {url}")


def test_unreachable(tmp_path, monkeypatch):
    c = SunoClient(None, session=DownSession({}))
    with pytest.raises(SunoUnreachable):
        c.get_clip(UUID, strict=True)
    clip = c.get_clip(UUID)  # non-strict: defaults, flagged
    assert c.unreachable
    with pytest.raises(SunoUnreachable) as ei:
        c.download_audio(clip, tmp_path / "a.mp3")
    assert "Can't reach Suno" in str(ei.value) and "internet" in str(ei.value)
    # pipeline: no audio attached -> clear unreachable error
    monkeypatch.setattr(requests, "Session", lambda: DownSession({}))
    with pytest.raises(SunoUnreachable):
        import_song({"libraryDir": str(tmp_path / "lib"), "sunoUrl": UUID})
    # suno_info reports it per link instead of raising
    out = suno_info([UUID], session=DownSession({}))
    assert out[0]["code"] == "suno-unreachable" and out[0]["id"] == UUID


def test_wav_download_is_kept_as_wav(synth_song, tmp_path, monkeypatch, no_sleep):
    d, _ = synth_song
    s3 = "https://suno-data-uploads.s3.amazonaws.com/studio/uploads/x_paid_wm.wav?X-Amz-Signature=abc"

    def dl_api(headers):
        r = FakeResp(200, {"url": s3})
        r.headers["Content-Type"] = "application/json"
        return r if headers.get("Authorization") == f"Bearer {JWT}" else FakeResp(401)

    routes = {
        f"{suno.API}/api/clip/{UUID}": FakeResp(200, _clip()),
        "https://suno.com/a/api/download/": dl_api,
        "https://suno-data-uploads.s3.amazonaws.com/": FakeResp(200, content=_wav_bytes(d / "song.wav")),
        "https://cdn2.suno.ai/": FakeResp(200, content=_png()),
    }
    monkeypatch.setattr(requests, "Session", lambda: FakeSession(routes))
    monkeypatch.setenv("KARAOKEY_SKIP_SEPARATION", "1")
    monkeypatch.setenv("KARAOKEY_ALIGN", "fallback")
    monkeypatch.setenv("SUNO_TOKEN", JWT)  # token from the environment only
    res = import_song({"jobId": "w", "libraryDir": str(tmp_path / "lib"), "sunoUrl": f"https://suno.com/song/{UUID}"})
    sd = Path(res["songDir"])
    assert (sd / "audio.wav").exists() and not (sd / "audio.mp3").exists()
    assert (tmp_path / "lib" / ".cache" / "suno" / UUID / "audio.wav").exists()
    assert "#AUDIO:audio.wav" in (sd / "song.txt").read_text()


def test_suno_info():
    sess = FakeSession({
        f"{suno.API}/api/clip/{UUID}": FakeResp(200, _clip()),
        f"{suno.API}/api/clip/{UUID2}": FakeResp(404),
        "https://suno.com/song/": FakeResp(404),
    })
    out = suno_info([f"https://suno.com/song/{UUID}?sh=x", f"https://suno.com/song/{UUID2}", "https://example.com/x"], session=sess)
    assert out[0] == {"url": f"https://suno.com/song/{UUID}?sh=x", "id": UUID, "title": "Neon Heart", "artist": "DJ Test",
                      "durationSec": pytest.approx(181.2), "coverUrl": CLIP["image_large_url"], "hasLyrics": True,
                      "tags": "synthwave, female vocals"}
    assert out[1]["id"] == UUID2 and "no song" in out[1]["error"]
    assert out[2]["code"] == "suno-bad-link"


def test_audio_info(synth_song, tmp_path):
    from karaokey_analyzer.audio import audio_info, read_id3, sniff_ext

    d, _ = synth_song
    info = audio_info([str(d / "song.wav"), str(tmp_path / "missing.mp3")])
    assert info[0]["format"] == "wav" and info[0]["durationSec"] > 5
    assert info[1]["error"] == "file not found"

    def frame(fid, text):
        body = b"\x03" + text.encode("utf-8")
        return fid + len(body).to_bytes(4, "big") + b"\x00\x00" + body

    frames = frame(b"TIT2", "Purrs Up! (Hang Eighteen)") + frame(b"TPE1", "komsky")
    tag = b"ID3\x03\x00\x00" + bytes([0, 0, (len(frames) >> 7) & 0x7F, len(frames) & 0x7F]) + frames
    mp3 = tmp_path / "x.mp3"
    mp3.write_bytes(tag + b"\xff\xfb\x90\x00" + b"\x00" * 64)
    assert read_id3(mp3) == {"title": "Purrs Up! (Hang Eighteen)", "artist": "komsky"}
    assert sniff_ext(mp3) == ".mp3"


SECRET = "s3cr3t-opaque-suno-token-value"


def test_redact_patterns():
    assert JWT not in redact(f"Authorization: Bearer {JWT}")
    assert JWT not in redact(f"bad token {JWT} here")
    assert "abc" not in redact("__session=abc; __client=def")
    assert "sig123" not in redact("https://s3/x.mp3?X-Amz-Signature=sig123&Expires=1")
    assert redact("plain message") == "plain message"


def test_token_never_logged_or_surfaced(tmp_path, monkeypatch, caplog, no_sleep):
    """Errors that echo the Authorization header / token must reach neither the logs nor the UI."""
    from karaokey_analyzer.server import Server

    def leaky(headers):
        raise RuntimeError(f"proxy rejected request with headers {headers!r} token={SECRET} jwt {JWT}")

    routes = {
        f"{suno.API}/api/clip/{UUID}": FakeResp(200, _clip()),
        "https://suno.com/a/api/download/": leaky,
        "https://cdn1.suno.ai/": leaky,
        "https://cdn2.suno.ai/": leaky,
        f"{suno.API}/api/gen/": leaky,
    }
    monkeypatch.setattr(requests, "Session", lambda: FakeSession(routes))
    out = io.BytesIO()
    srv = Server(out)
    caplog.set_level(logging.DEBUG)
    for i, tok in enumerate((SECRET, JWT, f"Bearer {JWT}")):
        fut = srv.handle_line(json.dumps({"id": i, "method": "import", "params": {
            "jobId": f"j{i}", "libraryDir": str(tmp_path / "lib"), "sunoUrl": UUID, "sunoToken": tok}}))
        fut.result(timeout=60)
    stream = out.getvalue().decode("utf-8")
    msgs = [json.loads(l) for l in stream.splitlines()]
    errors = [m["error"]["message"] for m in msgs if "error" in m]
    assert len(errors) == 3 and all(errors)
    logs = caplog.text + "\n".join(r.getMessage() for r in caplog.records)
    for blob in (stream, logs):
        assert SECRET not in blob
        assert JWT not in blob
        assert JWT.split(".")[1] not in blob


def test_cli_audio_with_suno_url(synth_song, tmp_path, monkeypatch, capsys):
    from karaokey_analyzer.cli import main

    d, _ = synth_song
    routes = {f"{suno.API}/api/clip/{UUID}": FakeResp(200, _clip()), "https://cdn1.suno.ai/": _no_download,
              "https://suno.com/a/api/download/": _no_download, "https://cdn2.suno.ai/": FakeResp(200, content=_png())}
    monkeypatch.setattr(requests, "Session", lambda: FakeSession(routes))
    monkeypatch.setenv("KARAOKEY_SKIP_SEPARATION", "1")
    monkeypatch.setenv("KARAOKEY_ALIGN", "fallback")
    rc = main(["import", "--audio", str(d / "song.wav"), "--suno-url", f"https://suno.com/song/{UUID}", "--out", str(tmp_path / "lib")])
    res = json.loads(capsys.readouterr().out.strip().splitlines()[-1])
    assert rc == 0, res
    assert Path(res["songDir"]).name == "DJ Test - Neon Heart"
