"""Model registry: report what is installed, download on demand into %LOCALAPPDATA%/KaraOKEY/models."""
from __future__ import annotations

import logging
import os
from typing import Optional

from .util import Job, models_dir

log = logging.getLogger(__name__)


def _spec() -> list[dict]:
    from . import align, f0, separate

    sep_dir = separate.separation_dir()
    return [
        {"name": "swift-f0", "task": "pitch", "sizeMb": 0.4, "required": True,
         "available": "swift-f0" in f0.available_engines(), "installed": "swift-f0" in f0.available_engines()},
        {"name": "mel-band-roformer-vocals", "task": "separation", "file": separate.ROFORMER, "sizeMb": 913,
         "available": separate.separator_available(), "installed": (sep_dir / separate.ROFORMER).exists()},
        {"name": "htdemucs", "task": "separation", "file": separate.DEMUCS, "sizeMb": 84,
         "available": separate.separator_available(), "installed": (sep_dir / separate.DEMUCS).exists() and any(sep_dir.glob("*.th"))},
        {"name": "mms-300m-forced-aligner", "task": "align", "sizeMb": 1260,
         "available": align.ctc_available(), "installed": (align.mms_model_dir() / "config.json").exists()},
        {"name": "rmvpe", "task": "pitch", "sizeMb": 181,
         "available": _has("rmvpe_onnx"), "installed": f0.rmvpe_model_path().exists()},
    ]


def _has(mod: str) -> bool:
    try:
        __import__(mod)
        return True
    except Exception:
        return False


def list_models() -> dict:
    return {"models": [{k: v for k, v in m.items() if k != "file"} for m in _spec()], "dir": str(models_dir())}


def download_models(names: Optional[list[str]] = None, job: Optional[Job] = None) -> dict:
    job = job or Job("models")
    specs = [m for m in _spec() if (names is None or m["name"] in names)]
    todo = [m for m in specs if not m["installed"] and m["available"]]
    skipped = [m["name"] for m in specs if not m["available"]]
    errors: dict[str, str] = {}
    for k, m in enumerate(todo):
        base = k / max(1, len(todo))
        job.progress("download", base, f"downloading {m['name']} (~{m['sizeMb']} MB)", model=m["name"])
        try:
            if m["task"] == "separation":
                from .separate import download_model

                download_model(m["file"])
            elif m["task"] == "align":
                from .align import ensure_mms

                ensure_mms()
            elif m["name"] == "rmvpe":
                from rmvpe_onnx import ensure_model

                from .f0 import rmvpe_model_path

                p = rmvpe_model_path()
                p.parent.mkdir(parents=True, exist_ok=True)
                ensure_model(str(p))
        except Exception as e:
            log.warning("download of %s failed: %s", m["name"], e)
            errors[m["name"]] = str(e)
        job.progress("download", (k + 1) / max(1, len(todo)), f"{m['name']} done", model=m["name"])
    job.progress("done", 1.0, "models ready" if not errors else "some downloads failed")
    out = list_models()
    out["errors"] = errors
    out["unavailable"] = skipped
    return out


def setup_hf_env() -> None:
    """Keep Hugging Face caches inside our models dir."""
    os.environ.setdefault("HF_HOME", str(models_dir() / "hf"))
    os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")
