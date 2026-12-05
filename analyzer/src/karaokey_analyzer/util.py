"""Small shared helpers: logging, paths, hashing, progress plumbing."""
from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import sys
import threading
from pathlib import Path
from typing import Any, Callable, Optional

log = logging.getLogger("karaokey")


def setup_logging(level: int = logging.INFO) -> None:
    root = logging.getLogger()
    if not any(getattr(h, "_karaokey", False) for h in root.handlers):
        h = logging.StreamHandler(sys.stderr)
        h.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(name)s: %(message)s"))
        h._karaokey = True  # type: ignore[attr-defined]
        root.addHandler(h)
    root.setLevel(level)


def models_dir() -> Path:
    env = os.environ.get("KARAOKEY_MODELS")
    if env:
        p = Path(env)
    elif sys.platform == "win32":
        base = os.environ.get("LOCALAPPDATA") or str(Path.home() / "AppData" / "Local")
        p = Path(base) / "KaraOKEY" / "models"
    elif sys.platform == "darwin":
        p = Path.home() / "Library" / "Application Support" / "KaraOKEY" / "models"
    else:
        p = Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local" / "share") / "KaraOKEY" / "models"
    p.mkdir(parents=True, exist_ok=True)
    return p


def sha256_file(path: Path | str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


_WIN_RESERVED = {"CON", "PRN", "AUX", "NUL", *(f"COM{i}" for i in range(1, 10)), *(f"LPT{i}" for i in range(1, 10))}


def sanitize_filename(name: str, max_len: int = 120) -> str:
    """Make a string safe as a Windows (and POSIX) folder name."""
    name = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "", name)
    name = re.sub(r"\s+", " ", name).strip().rstrip(". ")
    if not name:
        name = "Untitled"
    if name.split(".")[0].upper() in _WIN_RESERVED:
        name = "_" + name
    if len(name) > max_len:
        name = name[:max_len].rstrip(". ")
    return name


def write_json(path: Path, data: Any) -> None:
    tmp = path.with_suffix(path.suffix + ".tmp")
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=1)
    os.replace(tmp, path)


def read_json(path: Path) -> Any:
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


class Cancelled(Exception):
    pass


ProgressFn = Callable[[str, float, Optional[str]], None]


class Job:
    """Progress + cancellation handle passed through the pipeline."""

    def __init__(self, job_id: str = "", on_progress: Optional[Callable[[dict], None]] = None):
        self.job_id = job_id
        self._on_progress = on_progress
        self._cancel = threading.Event()

    def progress(self, stage: str, progress: float, message: Optional[str] = None, **extra: Any) -> None:
        evt = {"event": "progress", "jobId": self.job_id, "stage": stage, "progress": round(float(max(0.0, min(1.0, progress))), 4)}
        if message:
            evt["message"] = message
        evt.update(extra)
        if message:
            log.info("[%s] %s %.0f%% %s", self.job_id, stage, progress * 100, message)
        if self._on_progress:
            self._on_progress(evt)

    def cancel(self) -> None:
        self._cancel.set()

    def check(self) -> None:
        if self._cancel.is_set():
            raise Cancelled("import cancelled")
