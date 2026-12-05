"""Audio I/O: soundfile (wav/flac/ogg/mp3 via libsndfile>=1.1), ffmpeg fallback for anything else."""
from __future__ import annotations

import logging
import shutil
import os
import subprocess
from math import gcd
from pathlib import Path

import numpy as np

log = logging.getLogger(__name__)


def find_ffmpeg() -> str | None:
    """First ffmpeg candidate (see ffmpeg_candidates)."""
    c = ffmpeg_candidates()
    return c[0] if c else None


def ffmpeg_candidates() -> list[str]:
    """Bundled imageio-ffmpeg static build first (known-good), then any ffmpeg on PATH."""
    out: list[str] = []
    try:
        import imageio_ffmpeg

        out.append(imageio_ffmpeg.get_ffmpeg_exe())
    except Exception:
        pass
    exe = shutil.which("ffmpeg")
    if exe and exe not in out:
        out.append(exe)
    return out


AUDIO_MAGIC = (b"ID3", b"fLaC", b"OggS", b"RIFF")


def looks_like_audio(path: Path | str) -> bool:
    """Cheap sniff: MP3 (ID3 or frame sync), MP4/M4A (ftyp), Ogg, WAV, FLAC. Rejects HTML/JSON error pages."""
    try:
        with open(path, "rb") as f:
            head = f.read(16)
    except OSError:
        return False
    if head.startswith(AUDIO_MAGIC) or head[4:8] == b"ftyp":
        return True
    return len(head) >= 2 and head[0] == 0xFF and (head[1] & 0xE0) == 0xE0


def ffmpeg_decode(path: str, sr: int = 44100) -> np.ndarray:
    """Decode any audio to float32 stereo via ffmpeg into a temp WAV file (no stdout pipe), trying each ffmpeg."""
    import tempfile

    import soundfile as sf

    errors = []
    for exe in ffmpeg_candidates():
        fd, tmp = tempfile.mkstemp(suffix=".wav")
        os.close(fd)
        try:
            r = subprocess.run(
                [exe, "-nostdin", "-v", "error", "-y", "-i", path, "-vn", "-ac", "2", "-ar", str(sr), "-c:a", "pcm_f32le", tmp],
                capture_output=True, **_no_window(),
            )
            if r.returncode == 0:
                data, _ = sf.read(tmp, dtype="float32", always_2d=True)
                if len(data):
                    return data
            errors.append(f"{exe} exit {r.returncode}: {r.stderr.decode('utf-8', 'replace').strip()[-300:]}")
        except Exception as e:  # noqa: BLE001
            errors.append(f"{exe}: {e}")
        finally:
            try:
                os.unlink(tmp)
            except OSError:
                pass
    raise RuntimeError("ffmpeg could not decode " + path + (": " + " | ".join(errors) if errors else ": no ffmpeg found"))


def _no_window() -> dict:
    import sys

    # stdin=DEVNULL: the analyzer's own stdin is the JSON-RPC pipe; a child (ffmpeg) must never inherit it.
    kw: dict = {"stdin": subprocess.DEVNULL}
    if sys.platform == "win32":
        kw["creationflags"] = 0x08000000  # CREATE_NO_WINDOW
    return kw


def load_audio(path: Path | str, mono: bool = True) -> tuple[np.ndarray, int]:
    """Return float32 audio (mono: shape (n,), else (n, ch)) and sample rate."""
    path = str(path)
    try:
        import soundfile as sf

        data, sr = sf.read(path, dtype="float32", always_2d=True)
    except Exception as e:
        log.info("soundfile failed (%s); decoding with ffmpeg", e)
        sr = 44100
        data = ffmpeg_decode(path, sr)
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
