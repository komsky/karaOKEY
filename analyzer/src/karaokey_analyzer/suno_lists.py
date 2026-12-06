"""Suno playlists and profiles -> the songs in them (for bulk imports).

Public JSON, no sign-in needed for public playlists / profiles (a token is sent when the user has one, so their own
private playlists can work too):
- playlist: GET {API}/api/playlist/<uuid>?page=N  -> {name, playlist_clips: [{clip: {...}}], num_total_results, ...}
- profile:  GET {API}/api/profiles/<handle>?clips_sort_by=created_at&playlists_sort_by=created_at&page=N
            -> {display_name, handle, clips: [{...}], num_total_clips, ...}
Neither is documented, so every shape is parsed defensively: clips may be wrapped in {"clip": ...} or not, lists may
sit under other keys, totals may be missing. Pagination stops on an empty page, a page with nothing new (an API that
ignores `page`), the reported total, or the page / clip caps.
"""
from __future__ import annotations

import logging
import re
from typing import Any, Optional
from urllib.parse import quote

from .suno import (API, SONG_PAGE, SunoClient, SunoError, SunoUnreachable, _first, _is_network_error, _net_detail,
                   clip_info, parse_clip_json)
from .util import redact

log = logging.getLogger(__name__)

PLAYLIST_API = API + "/api/playlist/{id}?page={page}"
PROFILE_API = API + "/api/profiles/{handle}?clips_sort_by=created_at&playlists_sort_by=created_at&page={page}"

MAX_PAGES = 40
MAX_CLIPS = 500

_UUID = r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"
_PLAYLIST_RE = re.compile(r"suno\.(?:com|ai)/playlists?/(" + _UUID + ")", re.I)
_PROFILE_RE = re.compile(r"suno\.(?:com|ai)/(?:@|profile/@?)([A-Za-z0-9_.\-]{1,64})(?=$|[/?#])", re.I)
_SKIP_STATUS = {"error", "failed", "deleted"}
_NOT_JSON = -1  # status for "HTTP 200 but not JSON" (e.g. a login page)


def parse_collection_link(url: str) -> Optional[tuple[str, str]]:
    """("playlist", uuid) for suno.com/playlist/<uuid>, ("profile", handle) for suno.com/@handle (or /profile/handle)."""
    s = (url or "").strip()
    m = _PLAYLIST_RE.search(s)
    if m:
        return "playlist", m.group(1).lower()
    m = _PROFILE_RE.search(s)
    if m:
        return "profile", m.group(1)
    return None


def _clip_items(data: Any) -> list[dict]:
    """Clip dicts from one page, whatever the wrapping."""
    items: Any = None
    if isinstance(data, list):
        items = data
    elif isinstance(data, dict):
        for k in ("playlist_clips", "clips", "items", "data", "results"):
            if isinstance(data.get(k), list):
                items = data[k]
                break
        if items is None and isinstance(data.get("playlist"), dict):
            return _clip_items(data["playlist"])
    out = []
    for it in items or []:
        if isinstance(it, dict) and isinstance(it.get("clip"), dict):
            it = it["clip"]
        if isinstance(it, dict) and it.get("id"):
            out.append(it)
    return out


def _total(data: Any) -> Optional[int]:
    if not isinstance(data, dict):
        return None
    for k in ("num_total_results", "num_total_clips", "total_clips", "total", "clip_count", "num_clips"):
        v = data.get(k)
        if isinstance(v, int) and not isinstance(v, bool) and v >= 0:
            return v
    return None


def parse_page(data: Any, owner: str = "") -> dict:
    """One page of a playlist / profile -> {title, artist, coverUrl, total, clips: [clip_info...]}."""
    clips = []
    for raw in _clip_items(data):
        status = str(raw.get("status") or "").lower()
        if status in _SKIP_STATUS or raw.get("is_trashed") is True:
            continue
        cid = str(raw["id"]).lower()
        try:
            clip = parse_clip_json(raw, cid)
        except Exception:  # noqa: BLE001
            continue
        if not clip.artist and owner:
            clip.artist = owner
        info = clip_info(clip, SONG_PAGE.format(id=cid))
        info["id"] = cid
        clips.append(info)
    d = data if isinstance(data, dict) else {}
    if isinstance(d.get("playlist"), dict):
        d = {**d["playlist"], **{k: v for k, v in d.items() if k != "playlist"}}
    return {
        "title": str(_first(d, "name", "title", "display_name", "handle") or "").strip(),
        "artist": str(_first(d, "user_display_name", "display_name", "handle", "user_handle") or "").strip(),
        "coverUrl": _first(d, "image_url", "avatar_image_url", "image_large_url") or None,
        "total": _total(d),
        "clips": clips,
    }


def _get_json(client: SunoClient, url: str) -> tuple[int, Any]:
    """GET with the user's session when there is one (own private playlists), then without (public)."""
    tries = ([client._auth_headers()] if client.has_token else []) + [{}]
    status, data = 0, None
    for headers in tries:
        r = client.http.get(url, headers=headers, timeout=client.timeout)
        status = r.status_code
        if status == 200:
            try:
                return status, r.json()
            except Exception:  # noqa: BLE001
                return _NOT_JSON, None
        if status not in (401, 403):
            break
    return status, data


def resolve_collection(client: SunoClient, kind: str, ident: str, max_pages: int = MAX_PAGES,
                       max_clips: int = MAX_CLIPS) -> dict:
    """Walk the pages of a playlist / profile. Raises SunoError / SunoUnreachable when the first page fails;
    a later page failing returns what was found so far with `truncated: true`."""
    tmpl = PLAYLIST_API if kind == "playlist" else PROFILE_API
    what = "playlist" if kind == "playlist" else "profile"
    out: dict = {"kind": kind, "id": ident, "title": "", "artist": "", "coverUrl": None, "clips": []}
    seen: set[str] = set()
    total: Optional[int] = None
    page = 1
    while page <= max_pages:
        url = tmpl.format(id=ident, handle=quote(ident, safe=""), page=page)
        try:
            status, data = _get_json(client, url)
        except Exception as e:  # noqa: BLE001
            if page == 1:
                if _is_network_error(e):
                    raise SunoUnreachable(_net_detail(e))
                raise SunoError(f"Suno {what} lookup failed: {e}")
            log.warning("Suno %s page %s failed: %s", what, page, redact(e))
            out["truncated"] = True
            break
        if status != 200:
            if page == 1:
                if status == 404:
                    raise SunoError(f"Suno has no {what} at this link (private, deleted, or mistyped?)")
                if status in (401, 403):
                    raise SunoError(f"This Suno {what} is private (Suno answered {status})")
                if status == _NOT_JSON:
                    raise SunoError(f"Suno sent something that is not a {what}")
                raise SunoError(f"Suno answered HTTP {status} for this {what}")
            if status != 404:  # a 404 past the last page just means "no more"
                out["truncated"] = True
            break
        raw_ids = [str(c["id"]).lower() for c in _clip_items(data)]
        fresh = [i for i in raw_ids if i not in seen]
        if not fresh:
            break  # empty page, or Suno ignored `page` and sent the same songs again
        seen.update(fresh)
        p = parse_page(data, owner=out["artist"])
        if page == 1:
            out["title"], out["artist"], out["coverUrl"] = p["title"], p["artist"], p["coverUrl"]
            if kind == "profile" and not out["title"]:
                out["title"] = "@" + ident
        total = p["total"] if p["total"] is not None else total
        fresh_set = set(fresh)
        for c in p["clips"]:
            if c["id"] not in fresh_set or any(x["id"] == c["id"] for x in out["clips"]):
                continue
            c["artist"] = c.get("artist") or out["artist"]
            out["clips"].append(c)
            if len(out["clips"]) >= max_clips:
                break
        if len(out["clips"]) >= max_clips:
            out["truncated"] = bool(total is None or total > len(out["clips"]))
            break
        if total is not None and len(seen) >= total:
            break
        page += 1
    else:
        out["truncated"] = total is None or total > len(seen)
    if total is not None:
        out["total"] = total
    out["coverUrl"] = out["coverUrl"] or (out["clips"][0].get("coverUrl") if out["clips"] else None)
    return out


def suno_resolve(urls: list[str], token: Optional[str] = None, session: Any = None, max_pages: int = MAX_PAGES,
                 max_clips: int = MAX_CLIPS) -> list[dict]:
    """Songs in Suno playlist / profile links, in order:
    [{url, kind, id, title, artist, coverUrl, clips: [{url, id, title, artist, durationSec, coverUrl, hasLyrics, tags}],
      total?, truncated?}] or {url, kind?, id?, clips: [], error, code} per link."""
    client = SunoClient(token, session=session)
    out = []
    for u in [str(x) for x in urls or []]:
        parsed = parse_collection_link(u)
        if not parsed:
            out.append({"url": u, "clips": [], "error": "not a Suno playlist or profile link", "code": "suno-bad-link"})
            continue
        kind, ident = parsed
        try:
            res = resolve_collection(client, kind, ident, max_pages=max_pages, max_clips=max_clips)
            out.append({"url": u, **res})
        except SunoError as e:
            out.append({"url": u, "kind": kind, "id": ident, "clips": [], "error": str(e), "code": e.code})
        except Exception as e:  # noqa: BLE001
            out.append({"url": u, "kind": kind, "id": ident, "clips": [], "error": redact(e), "code": "suno"})
    return out
