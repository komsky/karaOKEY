"""Self-test: bundled MP3/M4A decode, SwiftF0, synthetic end-to-end import; also over the JSON-RPC server."""
import json
import os
import subprocess
import sys

from karaokey_analyzer.selftest import DATA, self_test
from karaokey_analyzer.util import Job


def test_bundled_fixtures_are_tiny():
    for name in ("tone.mp3", "tone.m4a"):
        p = DATA / name
        assert p.is_file() and 1000 < p.stat().st_size < 64_000


def test_self_test_passes_and_reports_timings():
    events = []
    res = self_test({"jobId": "st"}, Job("st", events.append))
    by = {s["name"]: s for s in res["steps"]}
    assert list(by) == ["environment", "decode-mp3", "decode-m4a", "pitch-swiftf0", "import"]
    assert res["ok"] is True, res
    assert all(isinstance(s["ms"], int) and s["ms"] >= 0 and s["label"] for s in res["steps"])
    assert "220" in by["pitch-swiftf0"]["detail"] or "219" in by["pitch-swiftf0"]["detail"]
    assert events[-1]["stage"] == "done" and all(e["jobId"] == "st" for e in events)


def test_self_test_reports_failures_without_stopping(monkeypatch):
    import karaokey_analyzer.selftest as S

    monkeypatch.setattr(S, "DATA", S.DATA.parent / "no-such-dir")
    res = self_test({"steps": ["decode-mp3", "decode-m4a", "pitch-swiftf0"]})
    assert res["ok"] is False
    assert [s["ok"] for s in res["steps"]] == [False, False, False]
    assert "missing" in res["steps"][0]["detail"] or "No such file" in res["steps"][0]["detail"]


def test_self_test_over_rpc():
    req = json.dumps({"id": 7, "method": "self_test", "params": {"jobId": "st-rpc"}}) + "\n"
    p = subprocess.run([sys.executable, "-m", "karaokey_analyzer", "serve"], input=req.encode(), capture_output=True,
                       timeout=240, env=dict(os.environ))
    out = [json.loads(l) for l in p.stdout.decode().splitlines() if l.strip()]
    res = next(m for m in out if m.get("id") == 7)
    assert res["result"]["ok"] is True, res
    assert any(m.get("event") == "progress" and m.get("jobId") == "st-rpc" and m.get("stage") == "selftest" for m in out)


def test_ensure_ffmpeg_on_path_exposes_bundled_ffmpeg(monkeypatch, tmp_path):
    """audio-separator runs `ffmpeg -version` by name: without ffmpeg on PATH (most Windows users) we expose
    imageio-ffmpeg's binary as <models>/bin/ffmpeg."""
    import shutil
    import subprocess

    from karaokey_analyzer.audio import ensure_ffmpeg_on_path

    empty = tmp_path / "empty"
    empty.mkdir()
    monkeypatch.setenv("PATH", str(empty))
    monkeypatch.setenv("KARAOKEY_MODELS", str(tmp_path / "models"))
    assert shutil.which("ffmpeg") is None
    exe = ensure_ffmpeg_on_path()
    assert exe and str(tmp_path / "models" / "bin") in exe
    assert subprocess.run(["ffmpeg", "-version"], capture_output=True).returncode == 0
    assert ensure_ffmpeg_on_path() == exe  # idempotent
