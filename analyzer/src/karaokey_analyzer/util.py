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


# ------------------------------------------------------------------ secrets
# Suno tokens / cookies must never reach logs, progress events or error messages shown in the UI.
_SECRETS: set[str] = set()
_SECRET_LOCK = threading.Lock()
_REDACT_PATTERNS = [
    (re.compile(r"(?i)(bearer\s+)[^\s\"',;}\]]+"), r"\1[redacted]"),
    (re.compile(r"eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*"), "[redacted-token]"),
    (re.compile(r"(__session[\w-]*|__client[\w-]*|__refresh[\w-]*)=([^;\s\"'&]+)"), r"\1=[redacted]"),
    (re.compile(r"(?i)((?:x-amz-)?(?:signature|credential|security-token)|token|sig)=([^&\s\"']+)"), r"\1=[redacted]"),
    (re.compile(r"(?i)(password|passwd|api[_-]?key|client[_-]?secret|session[_-]?id)=([^&\s\"']+)"), r"\1=[redacted]"),
    # HTTP headers echoed into logs / exception texts
    (re.compile(r"(?im)^(\s*(?:set-)?cookie\s*:\s*)\S[^\r\n]*"), r"\1[redacted]"),
    (re.compile(r"(?i)(['\"]?(?:authorization|cookie|set-cookie)['\"]?\s*[:=]\s*['\"]?)(?!\[redacted)[^'\"\r\n,}]+"), r"\1[redacted]"),
    # JSON / dict reprs: "sunoToken": "...", 'cookie': '...'
    (re.compile(r"(?i)(['\"](?:[a-z_]*token|[a-z_]*secret|password|cookie|session)['\"]\s*:\s*['\"])(?!\[redacted)[^'\"]+"), r"\1[redacted]"),
]

# Keys whose values are secrets in structured data (params, settings): matched case-insensitively as substrings.
_SECRET_KEY = re.compile(r"(?i)(token|cookie|secret|passw|authoriz|session|signature|credential|api[_-]?key|private[_-]?key)")


def register_secret(value: Optional[str]) -> None:
    """Remember a secret so redact() strips it verbatim, whatever its shape."""
    if value and len(value.strip()) >= 8:
        with _SECRET_LOCK:
            _SECRETS.add(value.strip())


def redact(text: Any) -> str:
    """Remove bearer tokens, JWTs, Suno/Clerk cookies, signed-URL signatures and registered secrets."""
    s = "" if text is None else str(text)
    with _SECRET_LOCK:
        secrets = sorted(_SECRETS, key=len, reverse=True)
    for sec in secrets:
        if sec in s:
            s = s.replace(sec, "[redacted]")
    for pat, rep in _REDACT_PATTERNS:
        s = pat.sub(rep, s)
    return s


def is_secret_key(key: Any) -> bool:
    return isinstance(key, str) and bool(_SECRET_KEY.search(key))


def redact_obj(obj: Any) -> Any:
    """Deep copy of JSON-like data with secret-named keys blanked and every string passed through redact()."""
    if isinstance(obj, dict):
        out = {}
        for k, v in obj.items():
            if is_secret_key(k) and v not in (None, "", False):
                out[k] = "[redacted]"
            else:
                out[k] = redact_obj(v)
        return out
    if isinstance(obj, (list, tuple)):
        return [redact_obj(v) for v in obj]
    if isinstance(obj, str):
        return redact(obj)
    return obj


class _RedactingFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        return redact(super().format(record))


_factory_installed = False


def install_log_redaction() -> None:
    """Redact every log record at creation, so any handler (file, stderr, pytest caplog) only sees clean text."""
    global _factory_installed
    if _factory_installed:
        return
    _factory_installed = True
    orig = logging.getLogRecordFactory()

    def factory(*args: Any, **kwargs: Any) -> logging.LogRecord:
        rec = orig(*args, **kwargs)
        try:
            msg = rec.getMessage()
            clean = redact(msg)
            if clean != msg:
                rec.msg, rec.args = clean, ()
        except Exception:
            pass
        return rec

    logging.setLogRecordFactory(factory)


def setup_logging(level: int = logging.INFO) -> None:
    install_log_redaction()
    root = logging.getLogger()
    if not any(getattr(h, "_karaokey", False) for h in root.handlers):
        h = logging.StreamHandler(sys.stderr)
        h.setFormatter(_RedactingFormatter("%(asctime)s %(levelname)s %(name)s: %(message)s"))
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
            message = redact(message)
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
