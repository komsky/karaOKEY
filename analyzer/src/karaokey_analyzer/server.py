"""NDJSON JSON-RPC over stdio (see docs/contracts.md). stdout carries protocol only; logs go to stderr."""
from __future__ import annotations

import json
import logging
import platform
import sys
import threading
import traceback
from concurrent.futures import ThreadPoolExecutor
from typing import Any, BinaryIO, Callable, Optional

from . import __version__
from .util import Cancelled, Job, install_log_redaction, redact

log = logging.getLogger(__name__)


class Server:
    def __init__(self, out: BinaryIO):
        self.out = out
        self.lock = threading.Lock()
        self.heavy = threading.Lock()  # one import / download at a time
        self.jobs: dict[str, Job] = {}
        self.pool = ThreadPoolExecutor(max_workers=16)
        self.methods: dict[str, Callable[[dict, Any], Any]] = {
            "ping": self.ping,
            "import": self.import_,
            "suno_info": self.suno_info,
            "suno_resolve": self.suno_resolve,
            "audio_info": self.audio_info,
            "repitch": self.repitch,
            "models": self.models,
            "download_models": self.download_models,
            "self_test": self.self_test,
            "cancel": self.cancel,
            "shutdown": self.shutdown,
        }
        self._stop = threading.Event()
        install_log_redaction()

    # ------------------------------------------------------------------ io
    def send(self, obj: dict) -> None:
        data = (json.dumps(obj, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
        with self.lock:
            self.out.write(data)
            self.out.flush()

    def handle_line(self, raw: bytes | str) -> Optional[Any]:
        if isinstance(raw, bytes):
            raw = raw.decode("utf-8", errors="replace")
        line = raw.strip().lstrip("﻿")
        if not line:
            return None
        try:
            req = json.loads(line)
            if not isinstance(req, dict):
                raise ValueError("request must be a JSON object")
        except Exception as e:
            self.send({"id": None, "error": {"message": f"bad request: {e}"}})
            return None
        rid = req.get("id")
        method = req.get("method")
        params = req.get("params") or {}
        fn = self.methods.get(method)
        if fn is None:
            self.send({"id": rid, "error": {"message": f"unknown method: {method}"}})
            return None
        return self.pool.submit(self._run, rid, fn, params)

    def _run(self, rid: Any, fn, params: dict) -> None:
        try:
            result = fn(params, rid)
            self.send({"id": rid, "result": result})
        except Cancelled as e:
            self.send({"id": rid, "error": {"message": str(e), "code": "cancelled"}})
        except Exception as e:
            log.error("method failed: %s\n%s", e, traceback.format_exc())
            err = {"message": redact(str(e) or e.__class__.__name__)}
            code = getattr(e, "code", None)
            if isinstance(code, str):
                err["code"] = code
            self.send({"id": rid, "error": err})

    def serve(self, inp: BinaryIO) -> None:
        log.info("karaokey-analyzer %s serving on stdio", __version__)
        for raw in inp:
            self.handle_line(raw)
            if self._stop.is_set():
                break
        self.pool.shutdown(wait=True)

    # ------------------------------------------------------------------ methods
    def ping(self, params: dict, rid: Any) -> dict:
        from .align import ctc_available
        from .device import ort_providers, pick_device, torch_device
        from .f0 import available_engines
        from .separate import separator_available
        from .transcribe import transcribe_available

        return {
            "version": __version__,
            "device": pick_device(),
            "python": platform.python_version(),
            "providers": ort_providers(),
            # only once an import has loaded torch: importing it here races with an import job's thread on Windows
            # ("partially initialized module 'torch'")
            "torchDevice": torch_device() if "torch" in sys.modules else None,
            "features": {"separation": separator_available(), "ctc": ctc_available(), "f0": available_engines(),
                         "transcribe": transcribe_available()},
            "os": platform.platform(),
            "packages": _package_versions(),
        }

    def _job(self, params: dict, rid: Any, default: str) -> Job:
        job_id = str(params.get("jobId") or f"{default}-{rid}")
        job = Job(job_id, self.send)
        self.jobs[job_id] = job
        return job

    def import_(self, params: dict, rid: Any) -> dict:
        from .pipeline import import_song

        if not params.get("libraryDir"):
            raise ValueError("libraryDir is required")
        job = self._job(params, rid, "import")
        try:
            if not self.heavy.acquire(blocking=False):
                job.progress("ingest", 0.0, "queued behind another import")
                self.heavy.acquire()
            try:
                return import_song(params, job)
            finally:
                self.heavy.release()
        except Exception as e:
            job.progress("error", 1.0, redact(str(e) or e.__class__.__name__))
            raise
        finally:
            self.jobs.pop(job.job_id, None)

    def suno_info(self, params: dict, rid: Any) -> list:
        """{urls: [...], sunoToken?} -> [{url, id, title, artist, durationSec, coverUrl, hasLyrics} | {url, error, code}]"""
        from .suno import suno_info

        urls = params.get("urls") or ([params["url"]] if params.get("url") else [])
        if not isinstance(urls, list):
            raise ValueError("urls must be a list")
        return suno_info([str(u) for u in urls], params.get("sunoToken"))

    def suno_resolve(self, params: dict, rid: Any) -> list:
        """{urls: [...], sunoToken?, maxPages?, maxClips?} -> per playlist/profile link
        [{url, kind, id, title, artist, coverUrl, clips: [suno_info entries], total?, truncated?} | {url, clips: [], error, code}]"""
        from .suno_lists import MAX_CLIPS, MAX_PAGES, suno_resolve

        urls = params.get("urls") or ([params["url"]] if params.get("url") else [])
        if not isinstance(urls, list):
            raise ValueError("urls must be a list")
        max_pages = int(params.get("maxPages") or MAX_PAGES)
        max_clips = int(params.get("maxClips") or MAX_CLIPS)
        return suno_resolve([str(u) for u in urls], params.get("sunoToken"), max_pages=max(1, min(max_pages, 200)),
                            max_clips=max(1, min(max_clips, 5000)))

    def audio_info(self, params: dict, rid: Any) -> list:
        """{paths: [...]} -> [{path, name, durationSec, title?, artist?, format}]"""
        from .audio import audio_info

        paths = params.get("paths") or []
        if not isinstance(paths, list):
            raise ValueError("paths must be a list")
        return audio_info([str(p) for p in paths])

    def repitch(self, params: dict, rid: Any) -> dict:
        from .repitch import repitch

        if not params.get("songDir"):
            raise ValueError("songDir is required")
        return repitch(params["songDir"], params.get("lines"))

    def models(self, params: dict, rid: Any) -> dict:
        from .models import list_models

        return list_models()

    def download_models(self, params: dict, rid: Any) -> dict:
        from .models import download_models

        job = self._job(params, rid, "models")
        try:
            with self.heavy:
                return download_models(params.get("names"), job)
        finally:
            self.jobs.pop(job.job_id, None)

    def self_test(self, params: dict, rid: Any) -> dict:
        """{steps?: [names]} -> {ok, steps: [{name, label, ok, ms, detail}]} (see selftest.py)."""
        from .selftest import self_test

        job = self._job(params, rid, "self-test")
        try:
            if not self.heavy.acquire(blocking=False):
                job.progress("selftest", 0.0, "self-test waiting for the running import / download")
                self.heavy.acquire()
            try:
                return self_test(params, job)
            finally:
                self.heavy.release()
        finally:
            self.jobs.pop(job.job_id, None)

    def cancel(self, params: dict, rid: Any) -> dict:
        job = self.jobs.get(str(params.get("jobId")))
        if job:
            job.cancel()
        return {"ok": bool(job)}

    def shutdown(self, params: dict, rid: Any) -> dict:
        self._stop.set()
        return {"ok": True}


_PACKAGES = ("numpy", "scipy", "soundfile", "onnxruntime", "onnxruntime-directml", "swift-f0", "imageio-ffmpeg",
             "requests", "torch", "transformers", "huggingface-hub", "audio-separator", "rmvpe-onnx")


def _package_versions() -> dict:
    """Installed versions of the packages that matter for diagnostics (missing ones are left out)."""
    from importlib.metadata import PackageNotFoundError, version

    out = {}
    for name in _PACKAGES:
        try:
            out[name] = version(name)
        except PackageNotFoundError:
            pass
        except Exception:
            pass
    return out


def main_serve() -> int:
    out = sys.stdout.buffer
    # anything printed by libraries must not corrupt the protocol stream
    sys.stdout = sys.stderr
    # Keep the protocol pipes private: duplicate them, then point fd 0/1 at devnull/stderr so that no
    # child process (ffmpeg, audio-separator, torch helpers) can read RPC input or write into the protocol.
    import os

    inp = os.fdopen(os.dup(0), "rb")
    proto = os.fdopen(os.dup(1), "wb")
    devnull = os.open(os.devnull, os.O_RDONLY)
    os.dup2(devnull, 0)
    os.dup2(2, 1)
    out = proto
    Server(out).serve(inp)
    return 0
