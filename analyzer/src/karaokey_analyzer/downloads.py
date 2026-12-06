"""Resumable, verified HTTP downloads for model weights.

- Downloads go to `<dest>.part`; an interrupted download (network drop, app closed, cancel) resumes with an HTTP
  Range request next time instead of starting over (the separation + aligner models are ~2 GB together).
- Size (Content-Length / Content-Range / the expected size) and SHA-256 (when known) are verified before the
  `.part` file is renamed, so a truncated or corrupted file is never treated as installed.
- Network failures raise DownloadError with code "network" and a message that names the URL that failed and the
  likely cause (no internet, proxy, firewall, TLS interception), because that is what users can act on.
"""
from __future__ import annotations

import hashlib
import logging
import os
import time
from pathlib import Path
from typing import Callable, Optional
from urllib.parse import urlparse

from .util import redact

log = logging.getLogger(__name__)

USER_AGENT = "KaraOKEY-analyzer (model download)"
CHUNK = 1 << 18
ProgressCb = Callable[[int, Optional[int]], None]  # (bytes done in this file, total bytes or None)


class DownloadError(RuntimeError):
    def __init__(self, message: str, url: str = "", code: str = "download"):
        super().__init__(redact(message))
        self.url = redact(url)
        self.code = code


def hf_endpoint() -> str:
    """Hugging Face base URL (HF_ENDPOINT lets users behind a firewall use a mirror)."""
    return (os.environ.get("HF_ENDPOINT") or "https://huggingface.co").rstrip("/")


def _network_error(url: str, e: Exception) -> DownloadError:
    import requests

    host = urlparse(url).hostname or url
    if isinstance(e, requests.exceptions.ProxyError):
        why = "the proxy refused the connection"
    elif isinstance(e, requests.exceptions.SSLError):
        why = "the secure connection failed (a proxy or antivirus may be intercepting HTTPS)"
    elif isinstance(e, (requests.exceptions.ConnectTimeout, requests.exceptions.ReadTimeout)):
        why = "the connection timed out"
    else:
        why = "could not connect"
    msg = (f"Could not download from {host}: {why}. URL: {url} . Check the internet connection; a proxy or firewall "
           f"must allow {host}. Details: {e.__class__.__name__}: {e}")
    return DownloadError(msg, url, "network")


def _sha256(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def part_path(dest: Path) -> Path:
    return dest.with_name(dest.name + ".part")


def is_complete(dest: Path, size: Optional[int] = None, sha256: Optional[str] = None) -> bool:
    if not dest.is_file():
        return False
    if size is not None and dest.stat().st_size != size:
        return False
    return True if not sha256 else _sha256(dest) == sha256.lower()


def _total_from(resp, have: int) -> Optional[int]:
    cr = resp.headers.get("Content-Range")  # "bytes 100-999/1000"
    if cr and "/" in cr:
        tail = cr.rsplit("/", 1)[1].strip()
        if tail.isdigit():
            return int(tail)
    cl = resp.headers.get("Content-Length")
    if cl and cl.isdigit():
        return int(cl) + (have if resp.status_code == 206 else 0)
    return None


def download_file(url: str, dest: Path | str, *, size: Optional[int] = None, sha256: Optional[str] = None,
                  progress: Optional[ProgressCb] = None, check: Optional[Callable[[], None]] = None,
                  session=None, retries: int = 3, timeout: tuple[float, float] = (15.0, 60.0)) -> Path:
    """Download `url` to `dest` (resuming `dest.part`), verify size/SHA-256, then rename into place.

    `check()` is called per chunk (raise to cancel; the partial file is kept for the next attempt).
    """
    import requests

    dest = Path(dest)
    dest.parent.mkdir(parents=True, exist_ok=True)
    if is_complete(dest, size, sha256):
        if progress:
            progress(dest.stat().st_size, dest.stat().st_size)
        return dest
    part = part_path(dest)
    sess = session or requests.Session()
    attempt = 0
    while True:
        have = part.stat().st_size if part.exists() else 0
        if size is not None and have > size:
            part.unlink()
            have = 0
        headers = {"User-Agent": USER_AGENT, "Accept-Encoding": "identity"}
        if have:
            headers["Range"] = f"bytes={have}-"
        try:
            with sess.get(url, headers=headers, stream=True, timeout=timeout, allow_redirects=True) as resp:
                if resp.status_code == 416:  # nothing left to fetch (or the part file is bogus)
                    if have and (size is None or have == size):
                        break
                    part.unlink(missing_ok=True)
                    raise DownloadError(f"server refused the resume request (HTTP 416) for {url}", url)
                if resp.status_code not in (200, 206):
                    hint = " (the file may have moved, or a proxy blocks it)" if resp.status_code in (403, 404, 407, 451) else ""
                    raise DownloadError(f"HTTP {resp.status_code} from {url}{hint}", url,
                                        "network" if resp.status_code in (407, 502, 503, 504) else "http")
                if resp.status_code == 200 and have:
                    log.info("server ignored the Range request; restarting %s", dest.name)
                    have = 0
                total = _total_from(resp, have) or size
                if size is not None and total is not None and total != size:
                    raise DownloadError(f"{url} is {total} bytes, expected {size}", url, "size")
                done = have
                if progress:
                    progress(done, total)
                with open(part, "ab" if have else "wb") as f:
                    for chunk in resp.iter_content(CHUNK):
                        if check:
                            check()
                        if not chunk:
                            continue
                        f.write(chunk)
                        done += len(chunk)
                        if progress:
                            progress(done, total)
                if total is not None and done < total:
                    raise requests.exceptions.ChunkedEncodingError(f"connection closed at {done} of {total} bytes")
            break
        except DownloadError:
            raise
        except (requests.exceptions.ChunkedEncodingError, requests.exceptions.ConnectionError,
                requests.exceptions.Timeout) as e:
            attempt += 1
            grew = part.exists() and part.stat().st_size > have
            if attempt > retries and not grew:
                raise _network_error(url, e) from e
            if attempt > retries * 4:
                raise _network_error(url, e) from e
            log.warning("download of %s interrupted (%s); resuming (attempt %d)", dest.name, e, attempt)
            time.sleep(min(5.0, 0.5 * attempt))
        except requests.exceptions.RequestException as e:
            raise _network_error(url, e) from e

    got = part.stat().st_size
    if size is not None and got != size:
        raise DownloadError(f"incomplete download of {dest.name}: {got} of {size} bytes ({url})", url, "size")
    if sha256:
        digest = _sha256(part)
        if digest != sha256.lower():
            part.unlink(missing_ok=True)
            raise DownloadError(f"checksum mismatch for {dest.name} from {url} (got {digest[:12]}..., expected "
                                f"{sha256[:12]}...); the partial file was deleted, try again", url, "checksum")
    os.replace(part, dest)
    return dest


class Meter:
    """Bytes/s and ETA over a sliding window, for progress messages."""

    def __init__(self, window: float = 4.0):
        self.window = window
        self.samples: list[tuple[float, int]] = []

    def update(self, done: int, now: Optional[float] = None) -> float:
        now = time.monotonic() if now is None else now
        self.samples.append((now, done))
        while len(self.samples) > 2 and now - self.samples[0][0] > self.window:
            self.samples.pop(0)
        (t0, b0), (t1, b1) = self.samples[0], self.samples[-1]
        return (b1 - b0) / (t1 - t0) if t1 > t0 and b1 >= b0 else 0.0

    def reset(self) -> None:
        self.samples.clear()


def fmt_mb(n: float) -> str:
    return f"{n / 1e6:.0f} MB" if n >= 10e6 else f"{n / 1e6:.1f} MB"


def fmt_eta(sec: Optional[float]) -> str:
    if sec is None or sec <= 0 or sec != sec:
        return ""
    if sec < 90:
        return f"{sec:.0f} s left"
    if sec < 5400:
        return f"{sec / 60:.0f} min left"
    return f"{sec / 3600:.1f} h left"
