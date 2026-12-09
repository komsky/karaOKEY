"""Scripted stdin session against `karaokey-analyzer serve` (real subprocess, NDJSON)."""
import json
import os
import subprocess
import sys
from pathlib import Path

import synth


def _session(lines, env_extra=None, timeout=120):
    env = dict(os.environ, **(env_extra or {}))
    p = subprocess.run([sys.executable, "-m", "karaokey_analyzer", "serve"], input="".join(l + "\n" for l in lines).encode("utf-8"),
                       capture_output=True, timeout=timeout, env=env)
    out = [json.loads(l) for l in p.stdout.decode("utf-8").splitlines() if l.strip()]
    return p, out


def test_serve_session(synth_song, tmp_path):
    d, _ = synth_song
    lib = tmp_path / "Library ąę"
    reqs = [
        json.dumps({"id": 1, "method": "ping"}),
        "this is not json",
        json.dumps({"id": 2, "method": "nope"}),
        json.dumps({"id": 3, "method": "models"}),
        json.dumps({"id": 4, "method": "import", "params": {"jobId": "job-1", "libraryDir": str(lib), "audioPath": str(d / "song.wav"),
                                                            "vocalsPath": str(d / "vocals.wav"), "lyrics": synth.LYRICS,
                                                            "title": "Zażółć", "artist": "Gęś"}}, ensure_ascii=False),
        json.dumps({"id": 5, "method": "import", "params": {"jobId": "job-2", "libraryDir": str(lib)}}),
    ]
    p, out = _session(reqs, {"KARAOKEY_ALIGN": "fallback"})
    assert p.returncode == 0, p.stderr.decode()[-2000:]
    by_id = {m["id"]: m for m in out if "id" in m}
    ping = by_id[1]["result"]
    assert ping["version"] == "0.1.0" and ping["device"] in ("dml", "cuda", "cpu") and ping["python"].startswith("3.")
    assert by_id[None]["error"]["message"].startswith("bad request")
    assert "unknown method" in by_id[2]["error"]["message"]
    names = [m["name"] for m in by_id[3]["result"]["models"]]
    assert "swift-f0" in names and "mel-band-roformer-vocals" in names
    assert "result" in by_id[4], by_id[4]
    res = by_id[4]["result"]
    assert res["songId"] == "Gęś - Zażółć" and Path(res["songDir"]).joinpath("song.txt").exists()
    assert "error" in by_id[5]
    ev = [m for m in out if m.get("event") == "progress"]
    assert {e["jobId"] for e in ev} >= {"job-1", "job-2"}
    assert any(e["stage"] == "done" and e["jobId"] == "job-1" for e in ev)
    assert any(e["stage"] == "error" and e["jobId"] == "job-2" for e in ev)
    # every stdout line is protocol JSON (logs went to stderr)
    assert all(("id" in m) or (m.get("event") == "progress") for m in out)

    # repitch over the imported song
    p, out = _session([json.dumps({"id": 9, "method": "repitch", "params": {"songDir": res["songDir"], "lines": [0, 2]}})])
    assert out[0]["id"] == 9 and out[0]["result"]["ok"] is True
