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


def ensure_ffmpeg_on_path() -> str | None:
    """Make `ffmpeg` resolvable on PATH for libraries that shell out to it by name (audio-separator checks
    `ffmpeg -version` in Separator() and raises FileNotFoundError [WinError 2] without it; pydub too).
    Windows users rarely have ffmpeg on PATH: expose imageio-ffmpeg's static build (named
    ffmpeg-win-x86_64-vX.exe) as <models>/bin/ffmpeg(.exe) (hard link, else copy) and prepend that dir."""
    import sys

    found = shutil.which("ffmpeg")
    if found:
        return found
    try:
        import imageio_ffmpeg

        src = Path(imageio_ffmpeg.get_ffmpeg_exe())
    except Exception as e:  # noqa: BLE001
        log.warning("no ffmpeg on PATH and imageio-ffmpeg unavailable (%s)", e)
        return None
    from .util import models_dir

    d = models_dir() / "bin"
    dest = d / ("ffmpeg.exe" if sys.platform == "win32" else "ffmpeg")
    try:
        d.mkdir(parents=True, exist_ok=True)
        if not dest.exists() or dest.stat().st_size != src.stat().st_size:
            tmp = dest.with_name(dest.name + ".tmp")
            tmp.unlink(missing_ok=True)
            try:
                os.link(src, tmp)
            except OSError:
                shutil.copyfile(src, tmp)
            if sys.platform != "win32":
                tmp.chmod(0o755)
            os.replace(tmp, dest)
    except OSError as e:
        log.warning("could not expose ffmpeg at %s (%s); using its own folder", dest, e)
        d, dest = src.parent, src
        if dest.stem.lower() != "ffmpeg":
            return None
    os.environ["PATH"] = str(d) + os.pathsep + os.environ.get("PATH", "")
    log.info("ffmpeg for child processes: %s", dest)
    return shutil.which("ffmpeg")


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


def sniff_ext(path: Path | str) -> str | None:
    """Real container of a file from its magic bytes: .mp3 .wav .flac .ogg .m4a, or None."""
    try:
        with open(path, "rb") as f:
            head = f.read(16)
    except OSError:
        return None
    if head.startswith(b"RIFF") and head[8:12] == b"WAVE":
        return ".wav"
    if head.startswith(b"fLaC"):
        return ".flac"
    if head.startswith(b"OggS"):
        return ".ogg"
    if head[4:8] == b"ftyp":
        return ".m4a"
    if head.startswith(b"ID3") or (len(head) >= 2 and head[0] == 0xFF and (head[1] & 0xE0) == 0xE0):
        return ".mp3"
    return None


def _id3_text(frame: bytes) -> str:
    if not frame:
        return ""
    enc, body = frame[0], frame[1:]
    try:
        if enc == 0:
            txt = body.decode("latin-1")
        elif enc == 1:
            txt = body.decode("utf-16")
        elif enc == 2:
            txt = body.decode("utf-16-be")
        else:
            txt = body.decode("utf-8")
    except UnicodeDecodeError:
        txt = body.decode("utf-8", "replace")
    return txt.replace("\x00", " ").strip()


def read_id3(path: Path | str) -> dict:
    """Title/artist from an ID3v2.3/2.4 tag (Suno MP3 downloads carry one). Never raises."""
    out: dict = {}
    try:
        with open(path, "rb") as f:
            hdr = f.read(10)
            if len(hdr) < 10 or not hdr.startswith(b"ID3") or hdr[3] not in (3, 4):
                return out
            size = (hdr[6] << 21) | (hdr[7] << 14) | (hdr[8] << 7) | hdr[9]
            data = f.read(min(size, 1 << 20))
        ver, i = hdr[3], 0
        if hdr[5] & 0x40 and len(data) >= 4:  # extended header
            ext = int.from_bytes(data[:4], "big")
            i = (((data[0] << 21) | (data[1] << 14) | (data[2] << 7) | data[3]) if ver == 4 else ext + 4)
        want = {b"TIT2": "title", b"TPE1": "artist"}
        while i + 10 <= len(data):
            fid = data[i:i + 4]
            if not fid.strip(b"\x00"):
                break
            raw = data[i + 4:i + 8]
            fsize = ((raw[0] << 21) | (raw[1] << 14) | (raw[2] << 7) | raw[3]) if ver == 4 else int.from_bytes(raw, "big")
            if fsize <= 0:
                break
            if fid in want:
                out[want[fid]] = _id3_text(data[i + 10:i + 10 + fsize])
            i += 10 + fsize
    except Exception:  # noqa: BLE001
        pass
    return {k: v for k, v in out.items() if v}


def audio_duration(path: Path | str) -> float | None:
    """Duration in seconds via soundfile, else ffmpeg's header probe. None when unknown."""
    try:
        import soundfile as sf

        info = sf.info(str(path))
        if info.frames > 0 and info.samplerate > 0:
            return float(info.frames) / float(info.samplerate)
    except Exception:
        pass
    import re as _re

    for exe in ffmpeg_candidates():
        try:
            r = subprocess.run([exe, "-nostdin", "-hide_banner", "-i", str(path)], capture_output=True, timeout=30, **_no_window())
        except Exception:
            continue
        m = _re.search(rb"Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)", r.stderr)
        if m:
            return int(m.group(1)) * 3600 + int(m.group(2)) * 60 + float(m.group(3))
    return None


def audio_info(paths: list[str]) -> list[dict]:
    """[{path, name, durationSec, title?, artist?, format}] for the import screen's file-to-link matching."""
    out = []
    for p in paths or []:
        pp = Path(p)
        item: dict = {"path": str(p), "name": pp.stem}
        if not pp.is_file():
            item["error"] = "file not found"
            out.append(item)
            continue
        item["format"] = (sniff_ext(pp) or pp.suffix.lower() or "").lstrip(".") or None
        item["durationSec"] = audio_duration(pp)
        item.update(read_id3(pp))
        out.append(item)
    return out
