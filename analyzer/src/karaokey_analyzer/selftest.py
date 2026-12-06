"""One-click self-test of the analyzer on the user's machine (Settings > Run self-test).

Steps (each reports ok / ms / detail; a failure never stops the next step):
  environment     Python, numpy, onnxruntime + providers, compute device, ffmpeg candidates
  decode-mp3      bundled 3 s MP3 (selftest_data/tone.mp3) through audio.load_audio
  decode-m4a      bundled 3 s AAC/M4A (Suno serves m4a) through audio.load_audio (ffmpeg path)
  pitch-swiftf0   SwiftF0 on the decoded MP3: must find the 220 Hz tone (within 50 cents)
  import          tiny synthetic song with known lyrics, imported end to end (quick mode, provided vocal stem,
                  no models or network needed) into a temp library; checks the chart has the lyrics and notes
"""
from __future__ import annotations

import logging
import math
import platform
import shutil
import tempfile
import time
from pathlib import Path
from typing import Any, Callable, Optional

import numpy as np

from .util import Job, redact

log = logging.getLogger(__name__)

DATA = Path(__file__).parent / "selftest_data"
TONE_HZ = 220.0
SR = 44100

LYRICS = """[Verse]
Sing a little song
Hold the note so long
"""
# (syllable, midi, seconds) per line, matching the lyrics above
MELODY = [
    [("Sing", 62, .45), ("a", 64, .30), ("lit", 65, .30), ("tle", 64, .30), ("song", 62, .90)],
    [("Hold", 65, .45), ("the", 67, .30), ("note", 69, .50), ("so", 67, .35), ("long", 65, 1.1)],
]


def synth_song(lead_in: float = 1.0, line_gap: float = 0.8, seed: int = 0) -> np.ndarray:
    """Harmonic 'voice' with vibrato, one tone per syllable (mono float32 at 44.1 kHz)."""
    rng = np.random.default_rng(seed)
    parts = [np.zeros(int(lead_in * SR), np.float32)]
    for line in MELODY:
        for _syl, midi, dur in line:
            n = int(round(dur * SR))
            tt = np.arange(n) / SR
            f = 440.0 * 2 ** ((midi - 69) / 12) * (1 + 0.006 * np.sin(2 * np.pi * 5.5 * tt))
            ph = 2 * np.pi * np.cumsum(f) / SR
            x = sum((0.6 / h) * np.sin(h * ph) for h in range(1, 7))
            env = np.minimum(1, np.minimum(tt / 0.03, (dur - tt) / 0.04))
            parts.append((x * env * 0.5).astype(np.float32) + rng.normal(0, 0.002, n).astype(np.float32))
            parts.append(np.zeros(int(0.06 * SR), np.float32))
        parts.append(np.zeros(int(line_gap * SR), np.float32))
    parts.append(np.zeros(SR, np.float32))
    return np.concatenate(parts)


def _decode(name: str) -> tuple[np.ndarray, int, str]:
    from .audio import load_audio

    p = DATA / name
    if not p.is_file():
        raise FileNotFoundError(f"bundled test file missing: {p}")
    a, sr = load_audio(p)
    dur = len(a) / sr
    rms = float(np.sqrt(np.mean(np.square(a)))) if len(a) else 0.0
    if not 2.5 <= dur <= 3.5:
        raise RuntimeError(f"decoded {dur:.2f} s, expected about 3 s")
    if rms < 0.01:
        raise RuntimeError(f"decoded audio is silent (rms {rms:.4f})")
    return a, sr, f"{dur:.2f} s @ {sr} Hz, rms {rms:.2f}"


def _environment() -> str:
    from .audio import ffmpeg_candidates
    from .device import ort_providers, pick_device

    prov = ort_providers()
    if not prov:
        raise RuntimeError("onnxruntime could not be loaded (see the analyzer log)")
    ff = ffmpeg_candidates()
    return (f"Python {platform.python_version()}, numpy {np.__version__}, device {pick_device()}, providers "
            f"{', '.join(prov)}; ffmpeg: {ff[0] if ff else 'NOT FOUND'}")


def _pitch(audio: Optional[np.ndarray], sr: int) -> str:
    from .f0 import available_engines, compute_f0

    if audio is None:
        from .audio import load_audio

        audio, sr = load_audio(DATA / "tone.mp3")
    if "swift-f0" not in available_engines():
        raise RuntimeError("SwiftF0 is not installed")
    tr = compute_f0(audio, sr, "swift-f0")
    if tr.engine != "swift-f0":
        raise RuntimeError(f"SwiftF0 failed, fell back to {tr.engine}")
    voiced = tr.hz[tr.hz > 0]
    if len(voiced) < 0.4 * len(tr.hz):
        raise RuntimeError(f"only {len(voiced)} of {len(tr.hz)} frames voiced")
    med = float(np.median(voiced))
    cents = 1200 * math.log2(med / TONE_HZ)
    if abs(cents) > 50:
        raise RuntimeError(f"found {med:.1f} Hz, expected {TONE_HZ:.0f} Hz ({cents:+.0f} cents)")
    return f"{med:.1f} Hz ({cents:+.0f} cents), {len(voiced)} voiced frames"


def _import(job: Job, keep: bool = False) -> str:
    import soundfile as sf

    from .pipeline import import_song

    tmp = Path(tempfile.mkdtemp(prefix="karaokey-selftest-"))
    try:
        audio = synth_song()
        stereo = np.stack([audio, audio], 1)
        sf.write(str(tmp / "song.wav"), stereo, SR, subtype="PCM_16")
        sf.write(str(tmp / "vocals.wav"), stereo, SR, subtype="PCM_16")
        res = import_song({"libraryDir": str(tmp / "library"), "audioPath": str(tmp / "song.wav"),
                           "vocalsPath": str(tmp / "vocals.wav"), "lyrics": LYRICS, "title": "Self Test",
                           "artist": "KaraOKEY", "language": "en", "quality": "fast"}, job)
        chart = Path(res["songDir"]) / "song.txt"
        if not chart.is_file():
            raise RuntimeError("song.txt was not written")
        txt = chart.read_text(encoding="utf-8")
        notes = [l for l in txt.splitlines() if l[:1] in (":", "*", "F", "R", "G")]
        sung = "".join(l.split(" ", 4)[4] for l in notes if len(l.split(" ", 4)) == 5).lower().replace(" ", "")
        missing = [w for w in ("sing", "little", "song", "hold", "note", "long") if w not in sung]
        if missing:
            raise RuntimeError(f"chart is missing lyrics: {', '.join(missing)}")
        if len(notes) < 8:
            raise RuntimeError(f"only {len(notes)} notes in the chart")
        return f"{len(notes)} notes, lyrics complete, steps: {', '.join(res.get('steps', [])[:6]) if isinstance(res.get('steps'), list) else 'ok'}"
    finally:
        if not keep:
            shutil.rmtree(tmp, ignore_errors=True)


def self_test(params: dict, job: Optional[Job] = None) -> dict:
    job = job or Job(str(params.get("jobId") or "self-test"))
    only = params.get("steps")
    steps: list[dict[str, Any]] = []
    decoded: dict[str, Any] = {}
    plan: list[tuple[str, str, Callable[[], str]]] = [
        ("environment", "Python + ONNX runtime", _environment),
        ("decode-mp3", "Decode MP3", lambda: _keep(decoded, "mp3", _decode("tone.mp3"))),
        ("decode-m4a", "Decode M4A (AAC)", lambda: _keep(decoded, "m4a", _decode("tone.m4a"))),
        ("pitch-swiftf0", "Pitch (SwiftF0)", lambda: _pitch(*(decoded.get("mp3") or (None, SR)))),
        ("import", "Import a test song end to end", lambda: _import(Job(job.job_id + "-import", _forward(job)))),
    ]
    plan = [p for p in plan if not only or p[0] in only]
    for i, (name, label, fn) in enumerate(plan):
        job.check()
        job.progress("selftest", i / max(1, len(plan)), f"self-test: {label}", step=name)
        t0 = time.perf_counter()
        try:
            detail, ok = fn(), True
        except Exception as e:
            log.warning("self-test step %s failed: %s", name, e, exc_info=True)
            detail, ok = f"{e.__class__.__name__}: {e}", False
        steps.append({"name": name, "label": label, "ok": ok, "ms": round((time.perf_counter() - t0) * 1000),
                      "detail": redact(detail)})
    job.progress("done", 1.0, "self-test finished")
    return {"ok": all(s["ok"] for s in steps), "steps": steps}


def _keep(store: dict, key: str, decoded: tuple) -> str:
    a, sr, detail = decoded
    store[key] = (a, sr)
    return detail


def _forward(parent: Job):
    """Relay the inner import's progress as heartbeat for the self-test job (keeps the stuck detector quiet)."""

    def on(evt: dict) -> None:
        if parent._on_progress:
            parent._on_progress({**evt, "jobId": parent.job_id, "stage": "selftest",
                                 "message": "self-test import: " + str(evt.get("message") or evt.get("stage"))})

    return on
