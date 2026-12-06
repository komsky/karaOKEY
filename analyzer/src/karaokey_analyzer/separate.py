"""Vocal separation: Mel-Band RoFormer (python-audio-separator) -> htdemucs -> none (full mix)."""
from __future__ import annotations

import logging
import os
import shutil
from pathlib import Path
from typing import Optional

from .util import models_dir

log = logging.getLogger(__name__)

# Kim's Mel-Band RoFormer vocals model (MIT), as named in audio-separator's model list.
ROFORMER = "vocals_mel_band_roformer.ckpt"
DEMUCS = "htdemucs.yaml"
STEM_NAMES = {k: k.lower().replace(" ", "_") for k in ("Vocals", "Instrumental", "Other", "Drums", "Bass", "Guitar", "Piano", "No Vocals")}


def separation_dir() -> Path:
    d = models_dir() / "separation"
    d.mkdir(parents=True, exist_ok=True)
    return d


def separator_available() -> bool:
    import importlib.util

    return importlib.util.find_spec("audio_separator") is not None and importlib.util.find_spec("torch") is not None


def model_candidates() -> list[str]:
    env = os.environ.get("KARAOKEY_SEPARATION_MODEL")
    out = [env] if env else []
    for m in (ROFORMER, DEMUCS):
        if m not in out:
            out.append(m)
    return out


def _make_separator(out_dir: Path):
    from audio_separator.separator import Separator

    from .audio import ensure_ffmpeg_on_path
    from .device import pick_device

    ensure_ffmpeg_on_path()  # Separator() runs `ffmpeg -version` and raises without it

    kwargs = dict(model_file_dir=str(separation_dir()), output_dir=str(out_dir), output_format="WAV", log_level=logging.WARNING)
    try:
        import torch_directml  # noqa: F401

        if pick_device() == "dml":
            kwargs["use_directml"] = True
    except Exception:
        pass
    return Separator(**kwargs)


def download_model(name: str) -> None:
    import tempfile

    with tempfile.TemporaryDirectory() as td:
        sep = _make_separator(Path(td))
        sep.download_model_files(name)


def separate(audio_path: Path, out_dir: Path, job=None) -> tuple[Optional[Path], Optional[Path], str]:
    """Returns (vocals.wav, instrumental.wav, model_name) or (None, None, 'none') if every method failed."""
    out_dir.mkdir(parents=True, exist_ok=True)
    vocals, inst = out_dir / "vocals.wav", out_dir / "instrumental.wav"
    if not separator_available():
        log.warning("audio-separator not installed (install extra 'separation'); skipping separation")
        return None, None, "none"
    for model in model_candidates():
        try:
            if job:
                job.check()
                job.progress("separate", 0.2, f"separating vocals with {model} (first run downloads the model)")
            work = out_dir / "work"
            shutil.rmtree(work, ignore_errors=True)
            work.mkdir()
            sep = _make_separator(work)
            sep.load_model(model_filename=model)
            with _Heartbeat(job, model):
                files = sep.separate(str(audio_path), custom_output_names=STEM_NAMES)
            files = [Path(f) if os.path.isabs(f) else work / f for f in files]
            v, i = pick_stems(files, work)
            shutil.move(str(v), vocals)
            shutil.move(str(i), inst)
            shutil.rmtree(work, ignore_errors=True)
            return vocals, inst, model.rsplit(".", 1)[0]
        except Exception as e:
            if job and e.__class__.__name__ == "Cancelled":
                raise
            log.warning("separation with %s failed: %s", model, e)
    return None, None, "none"


class _Heartbeat:
    """Emit slowly advancing progress while a long blocking separation runs (no callbacks from the library)."""

    def __init__(self, job, model: str, lo: float = 0.2, hi: float = 0.53, tau: float = 240.0):
        self.job, self.model, self.lo, self.hi, self.tau = job, model, lo, hi, tau

    def __enter__(self):
        import threading
        import time

        self._stop = threading.Event()
        t0 = time.monotonic()

        def run():
            import math

            while not self._stop.wait(3.0):
                el = time.monotonic() - t0
                p = self.lo + (self.hi - self.lo) * (1 - math.exp(-el / self.tau))
                if self.job:
                    self.job.progress("separate", p, f"separating vocals ({self.model}) {el:.0f} s")

        self._t = threading.Thread(target=run, daemon=True)
        self._t.start()
        return self

    def __exit__(self, *a):
        self._stop.set()
        return False


def pick_stems(files: list[Path], work: Path) -> tuple[Path, Path]:
    """Find vocals + instrumental among separator outputs (names vary per model/architecture)."""
    import re

    def key(f: Path) -> str:
        m = re.search(r"\(([^)]*)\)", f.stem)  # default names look like "audio_(Vocals)_model"
        return (m.group(1) if m else f.stem).lower().replace(" ", "_")

    vocals = [f for f in files if "vocal" in key(f) and "no_vocal" not in key(f) and "instrumental" not in key(f)]
    if not vocals:
        raise RuntimeError(f"no vocals stem in {[f.name for f in files]}")
    v = vocals[0]
    rest = [f for f in files if f != v]
    inst = [f for f in rest if any(t in key(f) for t in ("instrumental", "no_vocal", "other", "accompaniment"))]
    if len(rest) == 1:
        return v, rest[0]
    if inst and len(rest) <= 2 and any(t in key(inst[0]) for t in ("instrumental", "no_vocal", "accompaniment")):
        return v, inst[0]
    if not rest:
        raise RuntimeError("separator produced only a vocals stem")
    # multi-stem (demucs 4 stems): sum everything that is not vocals
    return v, _mix(rest, work / "_instrumental_mix.wav")


def _mix(files: list[Path], dest: Path) -> Path:
    import numpy as np
    import soundfile as sf

    acc = None
    sr = 44100
    for f in files:
        a, sr = sf.read(str(f), dtype="float32", always_2d=True)
        acc = a if acc is None else acc[: len(a)] + a[: len(acc)]
    if acc is None:
        raise RuntimeError("no stems to mix")
    sf.write(str(dest), np.clip(acc, -1, 1), sr, subtype="PCM_16")
    return dest
