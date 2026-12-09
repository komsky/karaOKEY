"""Model registry: report what is installed, download on demand into %LOCALAPPDATA%/KaraOKEY/models.

Downloads are resumable (HTTP Range into `<file>.part`) and verified (size + SHA-256 where published) by
downloads.download_file. Progress events carry bytes / total / speed / ETA for the Models card:

  {"event": "progress", "jobId", "stage": "download", "progress": 0..1 (all requested models),
   "message": "mms-300m-forced-aligner: 312 / 1260 MB, 4.2 MB/s, 4 min left",
   "model", "file", "bytes", "total", "speed" (bytes/s), "eta" (s), "modelBytes", "modelTotal", "index", "count"}
"""
from __future__ import annotations

import logging
import os
import time
from pathlib import Path
from typing import Optional

from .downloads import DownloadError, Meter, download_file, fmt_eta, fmt_mb, hf_endpoint
from .util import Cancelled, Job, models_dir, redact

log = logging.getLogger(__name__)

RMVPE_REPO = "lj1995/VoiceConversionWebUI"
RMVPE_SHA256 = "5370e71ac80af8b4b7c793d27efd51fd8bf962de3a7ede0766dac0befa3660fd"
HF_PATTERNS = (".json", ".safetensors", ".txt")

# last failure per model (this process), shown in the Models card next to the Retry button
_last_errors: dict[str, dict] = {}


def _spec() -> list[dict]:
    """Models the Models card lists. `optional` ones are not part of "Download all" (picked in Settings, or fetched
    on first use)."""
    from . import align, f0, separate, transcribe

    sep_dir = separate.separation_dir()
    asr_ok = transcribe.transcribe_available()
    asr = [
        {"name": name, "task": "asr", "sizeMb": size, "optional": name != transcribe.DEFAULT_MODEL,
         "available": asr_ok, "installed": transcribe.asr_installed(name), "dir": str(transcribe.asr_model_dir(name)),
         "repo": repo}
        for name, (repo, size) in transcribe.ASR_MODELS.items()
    ]
    return [
        {"name": "swift-f0", "task": "pitch", "sizeMb": 0.4, "required": True,
         "available": "swift-f0" in f0.available_engines(), "installed": "swift-f0" in f0.available_engines()},
        {"name": "mel-band-roformer-vocals", "task": "separation", "file": separate.ROFORMER, "sizeMb": 913,
         "available": separate.separator_available(), "installed": (sep_dir / separate.ROFORMER).exists(),
         "dir": str(sep_dir)},
        {"name": "htdemucs", "task": "separation", "file": separate.DEMUCS, "sizeMb": 84,
         "available": separate.separator_available(), "installed": (sep_dir / separate.DEMUCS).exists() and any(sep_dir.glob("*.th")),
         "dir": str(sep_dir)},
        {"name": "mms-300m-forced-aligner", "task": "align", "sizeMb": 1260,
         "available": align.ctc_available(), "installed": (align.mms_model_dir() / "config.json").exists(),
         "dir": str(align.mms_model_dir())},
        {"name": "rmvpe", "task": "pitch", "sizeMb": 362,
         "available": _has("rmvpe_onnx"), "installed": f0.rmvpe_model_path().exists(), "dir": str(f0.rmvpe_model_path().parent)},
        *asr,
        {"name": "mel-band-roformer-karaoke", "task": "separation", "file": separate.KARAOKE, "sizeMb": 913, "optional": True,
         "available": separate.separator_available(), "installed": (sep_dir / separate.KARAOKE).exists(), "dir": str(sep_dir)},
        {"name": "mdx-net-voc-ft", "task": "separation", "file": separate.FAST, "sizeMb": 67, "optional": True,
         "available": separate.separator_available(), "installed": (sep_dir / separate.FAST).exists(), "dir": str(sep_dir)},
    ]


def _has(mod: str) -> bool:
    import importlib.util

    return importlib.util.find_spec(mod) is not None


def _partial_bytes(d: Optional[str]) -> int:
    if not d or not Path(d).is_dir():
        return 0
    return sum(p.stat().st_size for p in Path(d).rglob("*.part") if p.is_file())


def list_models() -> dict:
    out = []
    for m in _spec():
        row = {k: v for k, v in m.items() if k not in ("file", "dir", "repo")}
        row.setdefault("optional", False)
        row["sizeBytes"] = int(m["sizeMb"] * 1e6)
        partial = 0 if m["installed"] else _partial_bytes(m.get("dir"))
        if partial:
            row["partialBytes"] = partial
        if m["name"] in _last_errors and not m["installed"]:
            row["error"] = _last_errors[m["name"]]["message"]
            row["errorCode"] = _last_errors[m["name"]]["code"]
            if _last_errors[m["name"]].get("url"):
                row["errorUrl"] = _last_errors[m["name"]]["url"]
        out.append(row)
    return {"models": out, "dir": str(models_dir())}


# ------------------------------------------------------------------ download plans
# A plan is a list of files: {"url", "dest", "size"?, "sha256"?, "mirrors"?: [url, ...]}


def _hf_files(repo: str, dest_dir: Path, patterns=HF_PATTERNS, session=None) -> list[dict]:
    """List a Hugging Face repo (sizes + LFS SHA-256) via the tree API."""
    import requests

    api = f"{hf_endpoint()}/api/models/{repo}/tree/main?recursive=true"
    sess = session or requests.Session()
    try:
        r = sess.get(api, timeout=(15, 60), headers={"User-Agent": "KaraOKEY-analyzer"})
    except requests.exceptions.RequestException as e:
        from .downloads import _network_error

        raise _network_error(api, e) from e
    if r.status_code != 200:
        raise DownloadError(f"Hugging Face answered HTTP {r.status_code} for {api}", api, "network" if r.status_code >= 500 or r.status_code == 407 else "http")
    files = []
    for it in r.json():
        if it.get("type") != "file" or not str(it.get("path", "")).endswith(patterns):
            continue
        lfs = it.get("lfs") or {}
        files.append({
            "url": f"{hf_endpoint()}/{repo}/resolve/main/{it['path']}",
            "dest": dest_dir / it["path"],
            "size": lfs.get("size") or it.get("size"),
            "sha256": lfs.get("oid") or lfs.get("sha256"),
        })
    if not files:
        raise DownloadError(f"no model files listed at {api}", api, "http")
    # config.json last: its presence marks the model as installed
    files.sort(key=lambda f: f["dest"].name == "config.json")
    return files


def _separation_plan(model_file: str) -> Optional[list[dict]]:
    """Files audio-separator would fetch for `model_file`, with the same mirror order. None = let it download itself."""
    import tempfile

    from .separate import _make_separator, separation_dir

    try:
        with tempfile.TemporaryDirectory() as td:
            sep = _make_separator(Path(td))
            groups = sep.list_supported_model_files()
            sums = {}
            try:
                sums = sep.get_model_checksums() or {}
            except Exception:
                pass
    except Exception as e:
        log.info("could not list separator model files (%s); using audio-separator's own download", e)
        return None
    public = "https://github.com/TRvlvr/model_repo/releases/download/all_public_uvr_models"
    mirror = "https://github.com/nomadkaraoke/python-audio-separator/releases/download/model-configs"
    for mtype, models in groups.items():
        for _friendly, info in models.items():
            if info.get("filename") != model_file and model_file not in info.get("download_files", []):
                continue
            plan = []
            for f in info.get("download_files", []):
                if f.startswith("http"):
                    name, upstream = f.split("/")[-1], f
                elif mtype == "MDXC" and f.endswith(".yaml"):
                    name, upstream = f, f"{public}/mdx_model_data/mdx_c_configs/{f}"
                else:
                    name, upstream = f, f"{public}/{f}"
                plan.append({"url": f"{mirror}/{name}", "mirrors": [upstream], "dest": separation_dir() / name,
                             "sha256": sums.get(name) if isinstance(sums, dict) else None})
            return plan
    return None


def _plan(m: dict, session=None) -> Optional[list[dict]]:
    if m["name"] == "rmvpe":
        from .f0 import rmvpe_model_path

        return [{"url": f"{hf_endpoint()}/{RMVPE_REPO}/resolve/main/rmvpe.onnx", "dest": rmvpe_model_path(), "sha256": RMVPE_SHA256}]
    if m["task"] == "align":
        from .align import MMS_REPO, mms_model_dir

        return _hf_files(MMS_REPO, mms_model_dir(), session=session)
    if m["task"] == "asr":
        from .transcribe import HF_PATTERNS as ASR_PATTERNS

        return _hf_files(m["repo"], Path(m["dir"]), patterns=ASR_PATTERNS, session=session)
    if m["task"] == "separation":
        return _separation_plan(m["file"])
    return []


def _fallback_download(m: dict) -> None:
    """Library-managed download (no byte progress), when we could not build our own plan."""
    if m["task"] == "separation":
        from .separate import download_model

        download_model(m["file"])
    elif m["task"] == "align":
        from .align import ensure_mms

        ensure_mms()
    elif m["task"] == "asr":
        from .transcribe import ensure_asr

        ensure_asr(m["name"])


# ------------------------------------------------------------------ download


class _Progress:
    def __init__(self, job: Job, todo: list[dict]):
        self.job = job
        self.count = len(todo)
        self.est = [max(1, int(m["sizeMb"] * 1e6)) for m in todo]
        self.index = 0
        self.model = ""
        self.model_done = 0  # bytes of finished files of the current model
        self.meter = Meter()
        self.last_emit = 0.0

    def start_model(self, i: int, name: str) -> None:
        self.index, self.model, self.model_done = i, name, 0
        self.meter.reset()

    def overall(self, model_bytes: int) -> float:
        done_before = sum(self.est[: self.index])
        cur = min(model_bytes, self.est[self.index])
        return (done_before + cur) / max(1, sum(self.est))

    def file_cb(self, fname: str, plan_total: Optional[int]):
        def cb(done: int, total: Optional[int]) -> None:
            now = time.monotonic()
            speed = self.meter.update(self.model_done + done, now)
            final = total is not None and done >= total
            if now - self.last_emit < 0.25 and not final:
                return
            self.last_emit = now
            model_bytes = self.model_done + done
            model_total = plan_total if plan_total else max(self.est[self.index], self.model_done + (total or 0))
            eta = (model_total - model_bytes) / speed if speed > 0 and model_total > model_bytes else None
            parts = [f"{self.model}: {fmt_mb(model_bytes)} / {fmt_mb(model_total)}"]
            if speed > 0:
                parts.append(f"{speed / 1e6:.1f} MB/s")
            if fmt_eta(eta):
                parts.append(fmt_eta(eta))
            self.job.progress("download", self.overall(model_bytes), ", ".join(parts), model=self.model, file=fname,
                              bytes=done, total=total, modelBytes=model_bytes, modelTotal=model_total,
                              speed=round(speed), eta=None if eta is None else round(eta, 1),
                              index=self.index, count=self.count)
        return cb


def _download_plan(plan: list[dict], prog: _Progress, job: Job, session=None) -> None:
    sizes = [f.get("size") for f in plan]
    plan_total = sum(sizes) if sizes and all(isinstance(s, int) for s in sizes) else None
    for f in plan:
        urls = [f["url"], *f.get("mirrors", [])]
        err: Optional[DownloadError] = None
        for url in urls:
            try:
                download_file(url, f["dest"], size=f.get("size"), sha256=f.get("sha256"),
                              progress=prog.file_cb(Path(f["dest"]).name, plan_total), check=job.check, session=session)
                err = None
                break
            except DownloadError as e:
                log.warning("download %s failed: %s", url, e)
                err = e  # try the next mirror
        if err is not None:
            raise err
        prog.model_done += Path(f["dest"]).stat().st_size


def download_models(names: Optional[list[str]] = None, job: Optional[Job] = None, session=None) -> dict:
    job = job or Job("models")
    specs = [m for m in _spec() if (m["name"] in names if names is not None else not m.get("optional"))]
    todo = [m for m in specs if not m["installed"] and m["available"]]
    skipped = [m["name"] for m in specs if not m["available"]]
    errors: dict[str, str] = {}
    prog = _Progress(job, todo)
    for k, m in enumerate(todo):
        prog.start_model(k, m["name"])
        job.progress("download", prog.overall(0), f"downloading {m['name']} (~{m['sizeMb']} MB)", model=m["name"],
                     index=k, count=len(todo), modelBytes=0, modelTotal=int(m["sizeMb"] * 1e6))
        try:
            plan = _plan(m, session=session)
            if plan is None:
                _fallback_download(m)
            elif plan:
                _download_plan(plan, prog, job, session=session)
                if m["task"] == "separation":
                    _fallback_download(m)  # lets audio-separator verify / fetch anything extra; files already there
            _last_errors.pop(m["name"], None)
        except Cancelled:
            job.progress("download", prog.overall(prog.model_done), "download cancelled (it will resume next time)", model=m["name"])
            raise
        except Exception as e:
            msg = redact(str(e) or e.__class__.__name__)
            log.warning("download of %s failed: %s", m["name"], msg, exc_info=True)
            errors[m["name"]] = msg
            _last_errors[m["name"]] = {"message": msg, "code": getattr(e, "code", "download"), "url": getattr(e, "url", "")}
        job.progress("download", (k + 1) / max(1, len(todo)), f"{m['name']} {'failed' if m['name'] in errors else 'done'}",
                     model=m["name"], index=k, count=len(todo))
    job.progress("done", 1.0, "models ready" if not errors else "some downloads failed")
    out = list_models()
    out["errors"] = errors
    out["unavailable"] = skipped
    return out


def setup_hf_env() -> None:
    """Keep Hugging Face caches inside our models dir."""
    os.environ.setdefault("HF_HOME", str(models_dir() / "hf"))
    os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")
