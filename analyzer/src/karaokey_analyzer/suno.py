"""Suno access: song URL -> clip metadata, audio, cover, and (unofficial, opt-in) word-aligned lyrics.

The aligned-lyrics endpoint is unofficial and needs the user's own session token; the user
explicitly opted in. Every response shape is parsed defensively since none of it is documented.
"""
from __future__ import annotations

import json
import logging
import os
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Optional

from .util import redact, register_secret

log = logging.getLogger(__name__)

API = "https://studio-api.prod.suno.com"
DOWNLOAD_API = "https://suno.com/a/api/download/clip/{id}?format={fmt}"
CDN_AUDIO = "https://cdn1.suno.ai/{id}.mp3"
CDN_IMAGE = "https://cdn2.suno.ai/image_large_{id}.jpeg"
SONG_PAGE = "https://suno.com/song/{id}"
CLERK = "https://clerk.suno.com"
CLERK_JS = "5.15.0"
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36"

_UUID = re.compile(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}")
_JWT = re.compile(r"^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$")


# ------------------------------------------------------------------ errors shown to the user
NO_TOKEN_MSG = (
    "Suno only gives the song audio to signed-in users. Attach the MP3 you downloaded from Suno "
    "(Download > MP3) to this link and import again, or use \"Sign in to Suno\" in Settings."
)
EXPIRED_MSG = (
    "Your Suno sign-in has expired (Suno answered {status}). Use \"Sign in to Suno\" in Settings again, "
    "or attach the MP3 you downloaded from Suno to this link."
)
UNREACHABLE_MSG = (
    "Can't reach Suno ({detail}). Check the internet connection or firewall and try again, or attach the MP3 "
    "you downloaded from Suno and paste the lyrics."
)


class SunoError(RuntimeError):
    code = "suno"

    def __init__(self, message: str):
        super().__init__(redact(message))


class SunoNoToken(SunoError):
    code = "suno-no-token"

    def __init__(self, message: str = NO_TOKEN_MSG):
        super().__init__(message)


class SunoAuthExpired(SunoError):
    code = "suno-token-expired"

    def __init__(self, status: Any = 401):
        super().__init__(EXPIRED_MSG.format(status=status))


class SunoUnreachable(SunoError):
    code = "suno-unreachable"

    def __init__(self, detail: str = "network error"):
        super().__init__(UNREACHABLE_MSG.format(detail=detail))


def _is_network_error(e: BaseException) -> bool:
    try:
        import requests

        if isinstance(e, (requests.ConnectionError, requests.Timeout)):
            return True
        if isinstance(e, requests.RequestException):  # HTTPError etc. are OSError subclasses too
            return False
    except Exception:  # pragma: no cover
        pass
    return isinstance(e, (ConnectionError, TimeoutError, OSError)) and not isinstance(e, FileNotFoundError)


def _net_detail(e: BaseException) -> str:
    name = e.__class__.__name__
    return "timed out" if "Timeout" in name or isinstance(e, TimeoutError) else "no connection"


def resolve_token(token: Optional[str]) -> Optional[str]:
    """Token from the request / CLI, else the SUNO_TOKEN environment variable."""
    t = (token or "").strip() or (os.environ.get("SUNO_TOKEN") or "").strip()
    return t or None


def parse_suno_id(url_or_id: str) -> Optional[str]:
    """Accepts https://suno.com/song/<uuid>, app.suno.ai/song/<uuid>, ...?sh=..., or a bare uuid."""
    if not url_or_id:
        return None
    m = _UUID.search(url_or_id)
    return m.group(0).lower() if m else None


def parse_cookie(cookie: str) -> dict[str, str]:
    out: dict[str, str] = {}
    for part in cookie.split(";"):
        if "=" in part:
            k, v = part.split("=", 1)
            out[k.strip()] = v.strip().strip('"')
    return out


def jwt_expired(jwt: str, leeway: float = 30.0, now: Optional[float] = None) -> bool:
    """True when the JWT's `exp` claim is in the past (or within `leeway` seconds). Unreadable -> False."""
    import base64
    import time

    try:
        payload = jwt.split(".")[1]
        claims = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))
        exp = float(claims["exp"])
    except Exception:  # noqa: BLE001 - not a JWT we can read: let Suno decide
        return False
    return exp <= (time.time() if now is None else now) + leeway


def normalize_token(token: Optional[str]) -> tuple[Optional[str], Optional[str]]:
    """Return (bearer_jwt, clerk_client_cookie). Accepts a bare JWT, 'Bearer x', or a full Cookie header."""
    if not token:
        return None, None
    t = token.strip()
    if t.lower().startswith("cookie:"):
        t = t[7:].strip()
    if t.lower().startswith("bearer "):
        t = t[7:].strip()
    if "=" in t and (";" in t or t.startswith("__") or not _JWT.match(t)):
        jar = parse_cookie(t)
        jwt = jar.get("__session")
        if not jwt:
            for k, v in jar.items():
                if k.startswith("__session") and _JWT.match(v):
                    jwt = v
                    break
        client = jar.get("__client")
        if not client:
            for k, v in jar.items():
                if k.startswith("__client") and not k.startswith("__client_uat"):
                    client = v
                    break
        return jwt, client
    return t, None


@dataclass
class SunoWord:
    text: str  # cleaned word text (no tags / newlines)
    start: float
    end: float
    confidence: float
    newline_before: bool = False
    section: Optional[str] = None  # section tag that precedes this word


@dataclass
class SunoClip:
    id: str
    title: str = ""
    artist: str = ""
    lyrics: str = ""
    tags: str = ""
    audio_url: str = ""
    image_url: str = ""
    duration: Optional[float] = None
    raw: Optional[dict] = None

    def to_json(self) -> dict:
        d = dict(self.__dict__)
        d.pop("raw", None)
        return d


def _first(d: Any, *keys: str) -> Any:
    for k in keys:
        cur = d
        ok = True
        for part in k.split("."):
            if isinstance(cur, dict) and part in cur and cur[part] not in (None, ""):
                cur = cur[part]
            else:
                ok = False
                break
        if ok:
            return cur
    return None


def parse_clip_json(data: Any, clip_id: str) -> SunoClip:
    """Normalise the clip JSON (single clip, {'clips': [...]}, or a list)."""
    clip = data
    if isinstance(clip, dict) and isinstance(clip.get("clips"), list) and clip["clips"]:
        clip = clip["clips"][0]
    if isinstance(clip, list):
        clip = next((c for c in clip if isinstance(c, dict) and c.get("id") == clip_id), clip[0] if clip else {})
    if isinstance(clip, dict) and isinstance(clip.get("clip"), dict):
        clip = clip["clip"]
    if not isinstance(clip, dict):
        raise ValueError("unexpected clip JSON")
    md = clip.get("metadata") or {}
    lyrics = _first(clip, "metadata.prompt", "lyrics", "prompt") or ""
    if isinstance(md, dict) and md.get("type") == "gen" and md.get("gpt_description_prompt") and not md.get("prompt"):
        lyrics = ""  # description-mode song without explicit lyrics; prompt was a description, not lyrics
    dur = _first(clip, "metadata.duration", "duration")
    return SunoClip(
        id=str(clip.get("id") or clip_id),
        title=str(_first(clip, "title") or "").strip(),
        artist=str(_first(clip, "display_name", "handle", "user_display_name") or "").strip(),
        lyrics=str(lyrics),
        tags=str(_first(clip, "metadata.tags", "tags") or ""),
        audio_url=_usable_audio_url(_first(clip, "audio_url")),
        image_url=str(_first(clip, "image_large_url", "image_url") or ""),
        duration=float(dur) if isinstance(dur, (int, float)) else None,
        raw=clip,
    )


def _usable_audio_url(u: Any) -> str:
    """Suno returns audio_url='.../api/forbidden' for logged-out requests; treat that as missing."""
    u = str(u or "")
    return "" if (not u or "forbidden" in u) else u


def media_urls(clip: "SunoClip") -> list[str]:
    """Progressive media URLs (public CloudFront m4a/opus) from clip JSON media_urls."""
    raw = clip.raw if isinstance(getattr(clip, "raw", None), dict) else {}
    out = []
    for m in raw.get("media_urls") or []:
        if isinstance(m, dict) and m.get("url"):
            out.append(str(m["url"]))
    return out


def parse_song_page(html: str, clip_id: str) -> SunoClip:
    """Best-effort scrape of the public song page (og: tags + embedded Next.js data)."""
    def meta(prop: str) -> str:
        m = re.search(r'<meta[^>]+(?:property|name)="' + re.escape(prop) + r'"[^>]+content="([^"]*)"', html)
        if not m:
            m = re.search(r'<meta[^>]+content="([^"]*)"[^>]+(?:property|name)="' + re.escape(prop) + '"', html)
        return _html_unescape(m.group(1)) if m else ""

    clip = SunoClip(id=clip_id)
    title = meta("og:title")
    m = re.match(r"^(.*?)\s+by\s+(.*?)(?:\s*\|\s*Suno)?$", title)
    if m:
        clip.title, clip.artist = m.group(1).strip(), m.group(2).strip()
    else:
        clip.title = re.sub(r"\s*\|\s*Suno$", "", title).strip()
    clip.image_url = meta("og:image")
    clip.audio_url = meta("og:audio") or meta("og:audio:url")
    # Embedded Next.js flight data: JSON-encoded string chunks inside self.__next_f.push([1, "..."]).
    texts = [html]
    for m in re.finditer(r'self\.__next_f\.push\(\[\d+,\s*("(?:[^"\\]|\\.)*")\]\)', html):
        try:
            texts.append(json.loads(m.group(1)))
        except Exception:
            pass
    blob = "".join(texts[1:]) + texts[0]
    for key, attr in (("prompt", "lyrics"), ("tags", "tags"), ("display_name", "artist"), ("title", "title"), ("audio_url", "audio_url"), ("image_large_url", "image_url")):
        if getattr(clip, attr):
            continue
        val = _find_json_string(blob, key)
        if val:
            setattr(clip, attr, val)
    return clip


def _find_json_string(text: str, key: str) -> Optional[str]:
    dec = json.JSONDecoder()
    for m in re.finditer(r'"' + re.escape(key) + r'"\s*:\s*"', text):
        try:
            val, _ = dec.raw_decode(text, m.end() - 1)
            if isinstance(val, str) and val.strip():
                return val
        except Exception:
            continue
    return None


def _html_unescape(s: str) -> str:
    import html as _h

    return _h.unescape(s)


_SECTION_IN_WORD = re.compile(r"\[([^\]]*)\]")


def parse_aligned_words(data: Any) -> list[SunoWord]:
    """Parse the aligned_lyrics/v2 response defensively.

    Known shape: {"aligned_words": [{"word", "start_s", "end_s", "success", "p_align"}], ...}.
    Also tolerates a bare list, {"aligned_lyrics": [...]}, line objects with nested "words",
    and start/end without the _s suffix (or in ms).
    """
    items: Any = data
    if isinstance(data, dict):
        for k in ("aligned_words", "alignedWords", "words", "aligned_lyrics", "alignment", "data"):
            if isinstance(data.get(k), list):
                items = data[k]
                break
        else:
            items = []
    if not isinstance(items, list):
        return []
    flat: list[tuple[dict, bool]] = []
    for it in items:
        if isinstance(it, dict) and isinstance(it.get("words"), list) and not _has_word_text(it):
            for j, w in enumerate(it["words"]):
                if isinstance(w, dict):
                    flat.append((w, j == 0))
        elif isinstance(it, dict):
            flat.append((it, False))
    out: list[SunoWord] = []
    pending_section: Optional[str] = None
    pending_newline = False
    for w, line_start in flat:
        text = w.get("word")
        if text is None:
            text = w.get("text", "")
        text = str(text)
        start = _num(w, "start_s", "start", "startS", "start_time")
        end = _num(w, "end_s", "end", "endS", "end_time")
        if "start_ms" in w or "end_ms" in w:
            start = _num(w, "start_ms") / 1000.0 if "start_ms" in w else start
            end = _num(w, "end_ms") / 1000.0 if "end_ms" in w else end
        if start is None or end is None:
            continue
        if line_start:
            pending_newline = True
        # sections and newlines are embedded in the word text, e.g. "[Verse 1]\nHello" or "world\n\n"
        for m in _SECTION_IN_WORD.finditer(text):
            from .lyrics import clean_section_name

            pending_section = clean_section_name(m.group(1))
            pending_newline = True
        body = _SECTION_IN_WORD.sub(" ", text)
        lead, core, trail = _split_ws(body)
        if "\n" in lead:
            pending_newline = True
        core = core.strip()
        if core:
            success = w.get("success", True)
            p = w.get("p_align", w.get("confidence", w.get("score")))
            conf = float(p) if isinstance(p, (int, float)) else (0.9 if success is not False else 0.2)
            conf = max(0.0, min(1.0, conf))
            if success is False or conf < 0.5:
                conf = min(conf, 0.3)
            for k, part in enumerate(core.split()):
                out.append(SunoWord(text=part, start=float(start), end=float(max(end, start)), confidence=conf,
                                    newline_before=pending_newline and k == 0, section=pending_section if k == 0 else None))
            pending_newline = False
            pending_section = None
        if "\n" in trail:
            pending_newline = True
    if out:
        out[0].newline_before = True
    return out


def _has_word_text(d: dict) -> bool:
    return isinstance(d.get("word"), str)


def _split_ws(s: str) -> tuple[str, str, str]:
    m = re.match(r"^(\s*)(.*?)(\s*)$", s, re.S)
    return (m.group(1), m.group(2), m.group(3)) if m else ("", s, "")


def _num(d: dict, *keys: str) -> Optional[float]:
    for k in keys:
        v = d.get(k)
        if isinstance(v, (int, float)) and not isinstance(v, bool):
            return float(v)
        if isinstance(v, str):
            try:
                return float(v)
            except ValueError:
                pass
    return None


class SunoClient:
    def __init__(self, token: Optional[str] = None, session: Any = None, timeout: float = 30.0):
        import requests

        self.http = session or requests.Session()
        self.http.headers.setdefault("User-Agent", UA)
        self.timeout = timeout
        token = resolve_token(token)
        register_secret(token)
        self.jwt, self.client_cookie = normalize_token(token)
        if self.jwt and self.client_cookie and jwt_expired(self.jwt):
            # "Sign in to Suno" stores `__client=...; __session=...`: the session JWT lasts about a minute to an
            # hour, the client cookie much longer, so mint a fresh JWT from it instead of sending a stale one.
            register_secret(self.jwt)
            self.jwt = None
        register_secret(self.jwt)
        register_secret(self.client_cookie)
        self.unreachable = False  # set when every metadata request failed at the network level

    @property
    def has_token(self) -> bool:
        return bool(self.jwt or self.client_cookie)

    # --- auth -------------------------------------------------------------
    def _auth_headers(self) -> dict[str, str]:
        if not self.jwt and self.client_cookie:
            try:
                self.jwt = self._jwt_from_clerk(self.client_cookie)
                register_secret(self.jwt)
            except Exception as e:
                log.warning("could not refresh Suno session from __client cookie: %s", e)
                self.client_cookie = None
                self._clerk_failed = True
        return {"Authorization": f"Bearer {self.jwt}"} if self.jwt else {}

    def _jwt_from_clerk(self, client: str) -> str:
        last: Exception | None = None
        for host in (CLERK, "https://auth.suno.com"):
            try:
                return self._jwt_from_clerk_host(host, client)
            except Exception as e:  # noqa: BLE001
                last = e
        raise RuntimeError(f"could not refresh Suno session: {last}")

    def _jwt_from_clerk_host(self, CLERK: str, client: str) -> str:
        hdr = {"Cookie": f"__client={client}"}
        r = self.http.get(f"{CLERK}/v1/client?_clerk_js_version={CLERK_JS}", headers=hdr, timeout=self.timeout)
        r.raise_for_status()
        resp = r.json().get("response") or {}
        sid = resp.get("last_active_session_id") or ((resp.get("sessions") or [{}])[0].get("id"))
        if not sid:
            raise RuntimeError("no active Suno session in cookie")
        r = self.http.post(f"{CLERK}/v1/client/sessions/{sid}/tokens?_clerk_js_version={CLERK_JS}", headers=hdr, timeout=self.timeout)
        r.raise_for_status()
        jwt = r.json().get("jwt")
        if not jwt:
            raise RuntimeError("Clerk returned no jwt")
        return jwt

    # --- clip -------------------------------------------------------------
    def get_clip(self, clip_id: str, strict: bool = False) -> SunoClip:
        """Clip metadata (works logged out for public and private songs). With strict=True, raise SunoError /
        SunoUnreachable instead of returning bare CDN defaults when Suno gave nothing."""
        errors = []
        net_errors: list[BaseException] = []
        attempts = 0
        for headers in ([self._auth_headers()] if self.has_token else []) + [{}]:
            attempts += 1
            try:
                r = self.http.get(f"{API}/api/clip/{clip_id}", headers=headers, timeout=self.timeout)
                if r.status_code == 200:
                    clip = parse_clip_json(r.json(), clip_id)
                    if clip.title or clip.audio_url or clip.lyrics:
                        return self._fill_defaults(clip)
                errors.append(f"clip api HTTP {r.status_code}")
            except Exception as e:
                errors.append(f"clip api: {e}")
                if _is_network_error(e):
                    net_errors.append(e)
        attempts += 1
        try:
            r = self.http.get(SONG_PAGE.format(id=clip_id), timeout=self.timeout)
            r.raise_for_status()
            clip = parse_song_page(r.text, clip_id)
            if clip.title or clip.lyrics or not strict:
                return self._fill_defaults(clip)
            errors.append("song page had no song info")
        except Exception as e:
            errors.append(f"song page: {e}")
            if _is_network_error(e):
                net_errors.append(e)
        self.unreachable = len(net_errors) == attempts
        log.warning("Suno metadata unavailable (%s)", "; ".join(errors))
        if strict:
            if self.unreachable:
                raise SunoUnreachable(_net_detail(net_errors[-1]))
            raise SunoError("Suno has no song at this link (deleted, or a playlist/profile link?)")
        return self._fill_defaults(SunoClip(id=clip_id))

    @staticmethod
    def _fill_defaults(clip: SunoClip) -> SunoClip:
        if not clip.audio_url:
            clip.audio_url = CDN_AUDIO.format(id=clip.id)
        if not clip.image_url:
            clip.image_url = CDN_IMAGE.format(id=clip.id)
        return clip

    # --- downloads ----------------------------------------------------------
    def download(self, url: str, dest: Path, progress=None, headers: Optional[dict] = None) -> Path:
        tmp = dest.with_suffix(dest.suffix + ".part")
        with self.http.get(url, stream=True, timeout=self.timeout, headers=headers or {}) as r:
            r.raise_for_status()
            total = int(r.headers.get("Content-Length") or 0)
            done = 0
            with open(tmp, "wb") as f:
                for chunk in r.iter_content(1 << 16):
                    if chunk:
                        f.write(chunk)
                        done += len(chunk)
                        if progress and total:
                            progress(done / total)
        if tmp.stat().st_size == 0:
            tmp.unlink()
            raise RuntimeError(f"empty download from {url}")
        tmp.replace(dest)
        return dest

    def official_download_url(self, clip_id: str, fmt: str = "mp3", wait_s: float = 90.0) -> Optional[str]:
        """Suno's own Download button: GET suno.com/a/api/download/clip/<id>?format=mp3 (needs the user's
        session) returns JSON holding a short-lived signed URL (S3 ..._paid_wm.mp3). It may answer before the
        file is ready, so poll. Returns None without a usable token."""
        import time

        headers = self._auth_headers()
        if not headers:
            return None
        url = DOWNLOAD_API.format(id=clip_id, fmt=fmt)
        deadline = time.monotonic() + wait_s
        last = ""
        while True:
            r = self.http.get(url, headers=headers, timeout=self.timeout)
            if r.status_code in (401, 403):
                raise SunoAuthExpired(r.status_code)
            r.raise_for_status()
            ctype = (r.headers.get("Content-Type") or "").lower()
            if "json" not in ctype:
                return url  # served the file directly
            found = _find_download_url(r.json())
            if found:
                return found
            last = str(r.text)[:200]
            if time.monotonic() > deadline:
                raise RuntimeError(f"Suno did not provide a download link in time: {last}")
            time.sleep(2.0)

    def download_audio(self, clip: SunoClip, dest: Path, progress=None) -> Path:
        """Official download with the user's session first. Suno's public player stream (media_urls .m4a) is
        obfuscated and cdn1 mp3 links are no longer public, so without a token there is no usable source."""
        from .audio import looks_like_audio

        errors: list[str] = []
        auth_error: Optional[SunoAuthExpired] = None
        net_errors = 0
        tries = 0
        candidates: list[tuple[str, Optional[dict]]] = []
        if self.has_token:
            tries += 1
            try:
                u = self.official_download_url(clip.id)
                if u:
                    hdr = self._auth_headers() if u.startswith(("https://suno.com", "https://studio-api")) else None
                    candidates.append((u, hdr))
                elif getattr(self, "_clerk_failed", False):
                    auth_error = SunoAuthExpired("401 while refreshing the session")
            except SunoAuthExpired as e:
                auth_error = e
                errors.append(f"official download: {e}")
            except Exception as e:  # noqa: BLE001
                errors.append(f"official download: {e}")
                net_errors += _is_network_error(e)
        if clip.audio_url:
            candidates.append((clip.audio_url, None))
        candidates.append((CDN_AUDIO.format(id=clip.id), None))
        for u, hdr in dict((c[0], c) for c in candidates).values():
            tries += 1
            try:
                self.download(u, dest, progress, headers=hdr)
                if not looks_like_audio(dest):
                    dest.unlink(missing_ok=True)
                    raise RuntimeError("response was not an audio file")
                return dest
            except Exception as e:  # noqa: BLE001
                errors.append(f"{u.split('?')[0]}: {e}")
                net_errors += _is_network_error(e)
                log.warning("audio download failed from %s: %s", u.split("?")[0], e)
        if tries and net_errors == tries:
            raise SunoUnreachable("no connection")
        if auth_error is not None:
            raise auth_error
        if not self.has_token:
            raise SunoNoToken()
        raise SunoError("could not download Suno audio: " + " | ".join(errors))

    # --- aligned lyrics -------------------------------------------------------
    def aligned_raw(self, clip_id: str) -> Optional[Any]:
        """Raw JSON of the (unofficial) aligned lyrics endpoint, or None without a usable token."""
        headers = self._auth_headers()
        if not headers:
            return None
        for path in (f"/api/gen/{clip_id}/aligned_lyrics/v2/", f"/api/gen/{clip_id}/aligned_lyrics/v2"):
            try:
                r = self.http.get(API + path, headers=headers, timeout=self.timeout)
                if r.status_code in (401, 403):
                    log.warning("Suno aligned lyrics: HTTP %s (token expired or invalid?)", r.status_code)
                    return None
                if r.status_code != 200:
                    log.warning("Suno aligned lyrics: HTTP %s", r.status_code)
                    continue
                return r.json()
            except Exception as e:
                log.warning("Suno aligned lyrics failed: %s", e)
        return None

    def aligned_words(self, clip_id: str) -> Optional[list[SunoWord]]:
        raw = self.aligned_raw(clip_id)
        return (parse_aligned_words(raw) or None) if raw is not None else None


def _find_download_url(data: Any) -> Optional[str]:
    """First http(s) URL in the download API JSON, preferring audio-looking ones."""
    urls: list[str] = []

    def walk(v: Any) -> None:
        if isinstance(v, str) and v.startswith("http"):
            urls.append(v)
        elif isinstance(v, dict):
            for x in v.values():
                walk(x)
        elif isinstance(v, list):
            for x in v:
                walk(x)

    walk(data)
    for u in urls:
        if any(ext in u.split("?")[0].lower() for ext in (".mp3", ".wav", ".m4a")):
            return u
    return urls[0] if urls else None


def clip_info(clip: SunoClip, url: str) -> dict:
    return {
        "url": url,
        "id": clip.id,
        "title": clip.title,
        "artist": clip.artist,
        "durationSec": clip.duration,
        "coverUrl": clip.image_url or None,
        "hasLyrics": bool((clip.lyrics or "").strip()),
        "tags": clip.tags or None,
    }


def suno_info(urls: list[str], token: Optional[str] = None, session: Any = None, max_workers: int = 4) -> list[dict]:
    """Metadata for several Suno links, in order: [{url, id, title, artist, durationSec, coverUrl, hasLyrics}]
    or {url, id?, error, code} per link. Used by the import screen to match downloaded MP3s to links."""
    from concurrent.futures import ThreadPoolExecutor

    client = SunoClient(token, session=session)

    def one(u: str) -> dict:
        cid = parse_suno_id(u)
        if not cid:
            return {"url": u, "error": "not a Suno song link", "code": "suno-bad-link"}
        try:
            return clip_info(client.get_clip(cid, strict=True), u)
        except SunoError as e:
            return {"url": u, "id": cid, "error": str(e), "code": e.code}
        except Exception as e:  # noqa: BLE001
            return {"url": u, "id": cid, "error": redact(e), "code": "suno"}

    urls = [str(u) for u in urls or []]
    if not urls:
        return []
    with ThreadPoolExecutor(max_workers=max(1, min(max_workers, len(urls)))) as ex:
        return list(ex.map(one, urls))
