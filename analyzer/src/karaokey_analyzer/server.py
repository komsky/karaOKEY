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
from .util import Cancelled, Job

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
            "repitch": self.repitch,
            "models": self.models,
            "download_models": self.download_models,
            "cancel": self.cancel,
            "shutdown": self.shutdown,
        }
        self._stop = threading.Event()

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
            self.send({"id": rid, "error": {"message": str(e) or e.__class__.__name__}})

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
        from .device import ort_providers, pick_device
        from .f0 import available_engines
        from .separate import separator_available

        return {
            "version": __version__,
            "device": pick_device(),
            "python": platform.python_version(),
            "providers": ort_providers(),
            "features": {"separation": separator_available(), "ctc": ctc_available(), "f0": available_engines()},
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
            job.progress("error", 1.0, str(e) or e.__class__.__name__)
            raise
        finally:
            self.jobs.pop(job.job_id, None)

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

    def cancel(self, params: dict, rid: Any) -> dict:
        job = self.jobs.get(str(params.get("jobId")))
        if job:
            job.cancel()
        return {"ok": bool(job)}

    def shutdown(self, params: dict, rid: Any) -> dict:
        self._stop.set()
        return {"ok": True}


def main_serve() -> int:
    out = sys.stdout.buffer
    # anything printed by libraries must not corrupt the protocol stream
    sys.stdout = sys.stderr
    Server(out).serve(sys.stdin.buffer)
    return 0
