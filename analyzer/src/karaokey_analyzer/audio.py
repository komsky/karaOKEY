"""Audio I/O: soundfile (wav/flac/ogg/mp3 via libsndfile>=1.1), ffmpeg fallback for anything else."""
from __future__ import annotations

import logging
import shutil
import subprocess
from math import gcd
from pathlib import Path

import numpy as np

log = logging.getLogger(__name__)


def find_ffmpeg() -> str | None:
    """ffmpeg on PATH, else the static binary shipped by the imageio-ffmpeg wheel (Windows has no ffmpeg)."""
    exe = shutil.which("ffmpeg")
    if exe:
        return exe
    try:
        import imageio_ffmpeg

        return imageio_ffmpeg.get_ffmpeg_exe()
    except Exception:
        return None


def _no_window() -> dict:
    import sys

    if sys.platform == "win32":
        return {"creationflags": 0x08000000}  # CREATE_NO_WINDOW
    return {}


def load_audio(path: Path | str, mono: bool = True) -> tuple[np.ndarray, int]:
    """Return float32 audio (mono: shape (n,), else (n, ch)) and sample rate."""
    path = str(path)
    try:
        import soundfile as sf

        data, sr = sf.read(path, dtype="float32", always_2d=True)
    except Exception as e:
        ffmpeg = find_ffmpeg()
        if not ffmpeg:
            raise RuntimeError(f"cannot decode {path}: {e} (and ffmpeg not found)") from e
        log.info("soundfile failed (%s); decoding with ffmpeg", e)
        sr = 44100
        out = subprocess.run(
            [ffmpeg, "-v", "error", "-i", path, "-f", "f32le", "-ac", "2", "-ar", str(sr), "-"],
            check=True, capture_output=True, **_no_window(),
        ).stdout
        data = np.frombuffer(out, dtype=np.float32).reshape(-1, 2).copy()
    if mono:
        return data.mean(axis=1).astype(np.float32), int(sr)
    return data.astype(np.float32), int(sr)


def save_wav(path: Path | str, audio: np.ndarray, sr: int) -> None:
    import soundfile as sf

    sf.write(str(path), np.clip(audio, -1.0, 1.0), sr, subtype="PCM_16")


def resample(audio: np.ndarray, sr_from: int, sr_to: int) -> np.ndarray:
    if sr_from == sr_to:
        return audio.astype(np.float32)
    from scipy.signal import resample_poly

    g = gcd(int(sr_from), int(sr_to))
    return resample_poly(audio, sr_to // g, sr_from // g, axis=0).astype(np.float32)


def duration_sec(path: Path | str) -> float:
    try:
        import soundfile as sf

        info = sf.info(str(path))
        return float(info.frames) / float(info.samplerate)
    except Exception:
        a, sr = load_audio(path)
        return len(a) / sr
