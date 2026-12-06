"""Suno playlist / profile resolution against synthetic recorded fixtures (tests/fixtures/suno, no real user data)."""
import json
from pathlib import Path

import pytest

from karaokey_analyzer import suno_lists
from karaokey_analyzer.server import Server
from karaokey_analyzer.suno_lists import parse_collection_link, parse_page, resolve_collection, suno_resolve
from karaokey_analyzer.suno import SunoClient
from test_suno import JWT, FakeResp

FIX = Path(__file__).parent / "fixtures" / "suno"
PL_ID = "11111111-2222-4333-8444-555555555555"
PL_URL = f"https://suno.com/playlist/{PL_ID}"


def load(name):
    return json.loads((FIX / name).read_text("utf-8"))


def cid(i):
    return f"00000000-0000-4000-8000-{i:012d}"


class UrlSession:
    """Exact-URL routes (FakeSession in test_suno matches by prefix, which cannot tell ?page=1 from ?page=10)."""

    def __init__(self, routes, default=None):
        self.routes, self.default, self.headers, self.calls = routes, default, {}, []

    def get(self, url, headers=None, timeout=None, stream=False):
        self.calls.append((url, dict(headers or {})))
        r = self.routes.get(url, self.default or FakeResp(404))
        if isinstance(r, BaseException):
            raise r
        return r(headers or {}) if callable(r) else r


def pl(page):
    return suno_lists.PLAYLIST_API.format(id=PL_ID, page=page)


def prof(handle, page):
    return suno_lists.PROFILE_API.format(handle=handle, page=page)


@pytest.mark.parametrize("url,expect", [
    (PL_URL, ("playlist", PL_ID)),
    (f"https://suno.com/playlist/{PL_ID.upper()}?sh=abc", ("playlist", PL_ID)),
    (f"https://app.suno.ai/playlist/{PL_ID}/", ("playlist", PL_ID)),
    ("https://suno.com/@synth.singer", ("profile", "synth.singer")),
    ("https://suno.com/@synth_singer?page=2", ("profile", "synth_singer")),
    ("suno.com/profile/synthsinger", ("profile", "synthsinger")),
    (f"https://suno.com/song/{PL_ID}", None),
    ("https://example.com/@someone", None),
    ("", None),
])
def test_parse_collection_link(url, expect):
    assert parse_collection_link(url) == expect


def test_parse_playlist_page():
    p = parse_page(load("playlist_page1.json"))
    assert p["title"] == "Party Mix (synthetic)" and p["artist"] == "Synthetic Host" and p["total"] == 6
    assert [c["title"] for c in p["clips"]] == ["First Song", "Second Song", "Third Song"]
    c = p["clips"][0]
    assert c["id"] == cid(1) and c["url"] == f"https://suno.com/song/{cid(1)}"
    assert c["coverUrl"].startswith("https://cdn2.suno.ai/image_large_") and c["durationSec"] == pytest.approx(121.0)
    assert c["hasLyrics"] is True and c["artist"] == "Synthetic Singer"


def test_parse_page_skips_broken_and_tolerates_shapes():
    p = parse_page(load("playlist_page2.json"), owner="Owner")
    assert [c["title"] for c in p["clips"]] == ["Fourth Song", "Sixth Song"]
    assert p["clips"][1]["artist"] == "Owner"  # clip without a name gets the playlist owner's
    prof_page = parse_page(load("profile_page1.json"))
    assert [c["title"] for c in prof_page["clips"]] == ["Profile Song A", "Profile Song B"]  # trashed one left out
    assert prof_page["title"] == "Synthetic Singer" and prof_page["total"] == 3
    # bare list, unwrapped clips, nested playlist object, junk
    bare = parse_page([{"id": cid(1).upper(), "title": "X"}, "junk", {"no": "id"}])
    assert [c["id"] for c in bare["clips"]] == [cid(1)]
    nested = parse_page({"playlist": {"name": "N", "clips": [{"clip": {"id": cid(2), "title": "Y"}}]}})
    assert nested["title"] == "N" and nested["clips"][0]["title"] == "Y"
    assert parse_page(None)["clips"] == [] and parse_page({"playlist_clips": None})["clips"] == []


def test_resolve_playlist_paginates():
    s = UrlSession({pl(1): FakeResp(200, load("playlist_page1.json")), pl(2): FakeResp(200, load("playlist_page2.json")),
                    pl(3): FakeResp(200, load("playlist_page3.json"))})
    [r] = suno_resolve([PL_URL], session=s)
    assert r["kind"] == "playlist" and r["id"] == PL_ID and r["title"] == "Party Mix (synthetic)"
    assert [c["id"] for c in r["clips"]] == [cid(i) for i in (1, 2, 3, 4, 6)]
    assert r["total"] == 6 and not r.get("truncated") and "error" not in r
    assert r["clips"][-1]["artist"] == "Synthetic Host"
    assert [u for u, _ in s.calls] == [pl(1), pl(2)]  # stops at the reported total, never asks for page 3
    assert r["coverUrl"] == "https://cdn2.suno.ai/playlist_fixture.jpeg"


def test_resolve_stops_on_empty_page_without_total():
    p1, p2 = load("playlist_page1.json"), load("playlist_page2.json")
    for p in (p1, p2):
        p.pop("num_total_results")
    s = UrlSession({pl(1): FakeResp(200, p1), pl(2): FakeResp(200, p2), pl(3): FakeResp(200, load("playlist_page3.json"))})
    [r] = suno_resolve([PL_URL], session=s)
    assert len(r["clips"]) == 5 and not r.get("truncated") and "total" not in r
    assert [u for u, _ in s.calls] == [pl(1), pl(2), pl(3)]


def test_resolve_stops_when_page_is_ignored():
    """An API that ignores ?page= keeps sending page 1: stop instead of looping to max_pages."""
    p1 = load("playlist_page1.json")
    p1.pop("num_total_results")
    s = UrlSession({}, default=FakeResp(200, p1))
    [r] = suno_resolve([PL_URL], session=s)
    assert len(r["clips"]) == 3 and len(s.calls) == 2


def test_resolve_caps_and_truncation():
    s = UrlSession({pl(1): FakeResp(200, load("playlist_page1.json")), pl(2): FakeResp(200, load("playlist_page2.json"))})
    [r] = suno_resolve([PL_URL], session=s, max_clips=2)
    assert len(r["clips"]) == 2 and r["truncated"] is True
    s = UrlSession({pl(1): FakeResp(200, load("playlist_page1.json"))})
    [r] = suno_resolve([PL_URL], session=s, max_pages=1)
    assert len(r["clips"]) == 3 and r["truncated"] is True
    # a later page failing keeps what was found
    s = UrlSession({pl(1): FakeResp(200, load("playlist_page1.json")), pl(2): FakeResp(500)})
    [r] = suno_resolve([PL_URL], session=s)
    assert len(r["clips"]) == 3 and r["truncated"] is True and "error" not in r
    s = UrlSession({pl(1): FakeResp(200, load("playlist_page1.json")), pl(2): ConnectionError("reset")})
    [r] = suno_resolve([PL_URL], session=s)
    assert len(r["clips"]) == 3 and r["truncated"] is True


def test_resolve_profile():
    handle = "synthsinger"
    s = UrlSession({prof(handle, 1): FakeResp(200, load("profile_page1.json"))})
    [r] = suno_resolve([f"https://suno.com/@{handle}"], session=s)
    assert r["kind"] == "profile" and r["id"] == handle and r["title"] == "Synthetic Singer"
    assert [c["title"] for c in r["clips"]] == ["Profile Song A", "Profile Song B"]
    assert r["coverUrl"] == "https://cdn1.suno.ai/avatar_fixture.jpg"
    assert s.calls[0][0] == f"https://studio-api.prod.suno.com/api/profiles/{handle}?clips_sort_by=created_at&playlists_sort_by=created_at&page=1"


def test_resolve_errors_per_link():
    s = UrlSession({prof("gone", 1): FakeResp(404), prof("private", 1): FakeResp(403), prof("html", 1): FakeResp(200, None, text="<html>")})
    out = suno_resolve(["https://suno.com/@gone", "https://suno.com/@private", "https://suno.com/@html", "https://example.com/x"], session=s)
    assert [o.get("code") for o in out] == ["suno", "suno", "suno", "suno-bad-link"]
    assert "no profile" in out[0]["error"] and "private" in out[1]["error"] and "not a profile" in out[2]["error"]
    assert all(o["clips"] == [] for o in out)
    assert out[0]["kind"] == "profile" and out[0]["id"] == "gone"

    class Down(UrlSession):
        def get(self, url, headers=None, timeout=None, stream=False):
            raise ConnectionError("no route")

    [r] = suno_resolve([PL_URL], session=Down({}))
    assert r["code"] == "suno-unreachable" and r["clips"] == []


def test_token_sent_then_public_retry():
    seen = []

    def route(headers):
        seen.append(headers.get("Authorization"))
        return FakeResp(401) if headers.get("Authorization") else FakeResp(200, load("playlist_page1.json"))

    s = UrlSession({pl(1): route, pl(2): FakeResp(404)})
    client = SunoClient(JWT, session=s)
    r = resolve_collection(client, "playlist", PL_ID)
    assert seen[:2] == [f"Bearer {JWT}", None] and len(r["clips"]) == 3
    assert not r.get("truncated")  # 404 after the last page is the normal end


def test_server_method(monkeypatch):
    captured = {}

    def fake(urls, token=None, max_pages=0, max_clips=0):
        captured.update(urls=urls, token=token, max_pages=max_pages, max_clips=max_clips)
        return [{"url": u, "clips": []} for u in urls]

    monkeypatch.setattr(suno_lists, "suno_resolve", fake)
    srv = Server(out=None)  # type: ignore[arg-type]
    res = srv.suno_resolve({"urls": [PL_URL], "sunoToken": "t", "maxPages": 999}, 1)
    assert res == [{"url": PL_URL, "clips": []}]
    assert captured == {"urls": [PL_URL], "token": "t", "max_pages": 200, "max_clips": suno_lists.MAX_CLIPS}
    assert srv.suno_resolve({"url": PL_URL}, 2)[0]["url"] == PL_URL
    with pytest.raises(ValueError):
        srv.suno_resolve({"urls": "nope"}, 3)
