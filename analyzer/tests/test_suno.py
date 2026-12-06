import json

import pytest

from karaokey_analyzer import suno
from karaokey_analyzer.suno import (SunoClient, normalize_token, parse_aligned_words, parse_clip_json,
                                    parse_song_page, parse_suno_id)

UUID = "0f2c9a1e-1b2c-4d5e-8f90-a1b2c3d4e5f6"
JWT = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.c2lnbmF0dXJl"

CLIP = {
    "id": UUID,
    "title": "Neon Heart",
    "display_name": "DJ Test",
    "audio_url": f"https://cdn1.suno.ai/{UUID}.mp3",
    "image_large_url": f"https://cdn2.suno.ai/image_large_{UUID}.jpeg",
    "metadata": {"prompt": "[Verse]\nHello my friend\n[Chorus]\nShine on", "tags": "synthwave, female vocals", "duration": 181.2},
}

ALIGNED = {
    "aligned_words": [
        {"word": "[Verse]\nHello", "start_s": 1.0, "end_s": 1.4, "success": True, "p_align": 0.95},
        {"word": "my", "start_s": 1.5, "end_s": 1.7, "success": True, "p_align": 0.9},
        {"word": "friend\n\n", "start_s": 1.8, "end_s": 2.5, "success": True, "p_align": 0.4},
        {"word": "[Chorus]\nShine", "start_s": 4.0, "end_s": 4.6, "success": False, "p_align": 0.9},
        {"word": "on", "start_s": 4.7, "end_s": 5.5, "success": True, "p_align": 0.99},
    ],
    "waveform_data": [0.1, 0.2],
    "hoot_cer": 0.05,
}


def test_parse_id():
    assert parse_suno_id(f"https://suno.com/song/{UUID}?sh=abc") == UUID
    assert parse_suno_id(f"https://app.suno.ai/song/{UUID.upper()}/") == UUID
    assert parse_suno_id(UUID) == UUID
    assert parse_suno_id("https://suno.com/playlist/xyz") is None


@pytest.mark.parametrize("tok,expect", [
    (JWT, (JWT, None)),
    ("Bearer " + JWT, (JWT, None)),
    (f"_ga=GA1.1; __session={JWT}; __client_uat=123", (JWT, None)),
    (f"Cookie: __session_Abc12={JWT}; foo=bar", (JWT, None)),
    ("__client=clientcookie; __client_uat=1", (None, "clientcookie")),
    # what the desktop "Sign in to Suno" window returns
    (f"__client=clientcookie; __session={JWT}", (JWT, "clientcookie")),
    ("", (None, None)),
])
def test_normalize_token(tok, expect):
    assert normalize_token(tok) == expect


def test_parse_clip_variants():
    c = parse_clip_json(CLIP, UUID)
    assert (c.title, c.artist, c.tags) == ("Neon Heart", "DJ Test", "synthwave, female vocals")
    assert c.lyrics.startswith("[Verse]")
    assert c.image_url.endswith(".jpeg") and c.duration == pytest.approx(181.2)
    assert parse_clip_json({"clips": [CLIP]}, UUID).title == "Neon Heart"
    assert parse_clip_json([{"id": "other"}, CLIP], UUID).title == "Neon Heart"
    bare = parse_clip_json({"id": UUID, "title": "X", "image_url": "u"}, UUID)
    assert bare.image_url == "u" and bare.lyrics == ""


def test_parse_aligned_words():
    ws = parse_aligned_words(ALIGNED)
    assert [w.text for w in ws] == ["Hello", "my", "friend", "Shine", "on"]
    assert ws[0].section == "Verse" and ws[0].newline_before
    assert ws[3].section == "Chorus" and ws[3].newline_before
    assert not ws[1].newline_before
    assert ws[2].confidence <= 0.3  # p_align < 0.5
    assert ws[3].confidence <= 0.3  # success false
    assert ws[4].confidence == pytest.approx(0.99)


def test_parse_aligned_variants():
    # bare list, start/end names, ms, line objects with nested words, garbage entries
    assert [w.text for w in parse_aligned_words([{"text": "a", "start": 1, "end": 2}])] == ["a"]
    ws = parse_aligned_words({"aligned_lyrics": [{"text": "line", "words": [{"word": "x", "start_ms": 1000, "end_ms": 1500}, {"word": "y", "start_s": 1.6, "end_s": 2}]}, "junk", {"word": "z"}]})
    assert [w.text for w in ws] == ["x", "y"] and ws[0].start == 1.0 and ws[0].newline_before
    assert parse_aligned_words({"weird": 1}) == []
    assert parse_aligned_words(None) == []
    # multi-word token is split, newline kept on the first piece only
    ws = parse_aligned_words({"aligned_words": [{"word": "\nfoo bar", "start_s": 0, "end_s": 1}]})
    assert [w.text for w in ws] == ["foo", "bar"] and ws[0].newline_before and not ws[1].newline_before


def test_parse_song_page():
    escaped = json.dumps(json.dumps({"prompt": "[Verse]\nLa la \"la\"", "tags": "pop"}))[1:-1]
    html = (f'<html><head><meta property="og:title" content="Neon Heart by DJ Test | Suno"/>'
            f'<meta property="og:image" content="https://cdn2.suno.ai/img.jpeg"/>'
            f'<meta property="og:audio" content="https://cdn1.suno.ai/{UUID}.mp3"/></head>'
            f'<script>self.__next_f.push([1,"{escaped}"])</script></html>')
    c = parse_song_page(html, UUID)
    assert (c.title, c.artist) == ("Neon Heart", "DJ Test")
    assert c.audio_url.endswith(".mp3") and c.image_url.endswith("img.jpeg")
    assert c.lyrics == '[Verse]\nLa la "la"'
    assert c.tags == "pop"


class FakeResp:
    def __init__(self, status=200, data=None, text="", content=b""):
        self.status_code, self._data, self.text, self.content = status, data, text, content
        self.headers = {"Content-Length": str(len(content))}

    def json(self):
        if self._data is None:
            raise ValueError("no json")
        return self._data

    def raise_for_status(self):
        if self.status_code >= 400:
            raise RuntimeError(f"HTTP {self.status_code}")

    def iter_content(self, n):
        yield self.content

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


class FakeSession:
    def __init__(self, routes):
        self.routes = routes
        self.headers = {}
        self.calls = []

    def _route(self, method, url, headers):
        self.calls.append((method, url, dict(headers or {})))
        for prefix, resp in self.routes.items():
            if url.startswith(prefix):
                return resp(headers or {}) if callable(resp) else resp
        return FakeResp(404)

    def get(self, url, headers=None, timeout=None, stream=False):
        return self._route("GET", url, headers)

    def post(self, url, headers=None, timeout=None):
        return self._route("POST", url, headers)


def test_client_clip_and_aligned(tmp_path):
    def aligned(headers):
        return FakeResp(200, ALIGNED) if headers.get("Authorization") == f"Bearer {JWT}" else FakeResp(401)

    sess = FakeSession({
        f"{suno.API}/api/clip/{UUID}": FakeResp(200, CLIP),
        f"{suno.API}/api/gen/{UUID}/aligned_lyrics/v2": aligned,
        "https://cdn1.suno.ai/": FakeResp(200, content=b"ID3mp3data"),
    })
    c = SunoClient(f"__session={JWT}", session=sess)
    clip = c.get_clip(UUID)
    assert clip.title == "Neon Heart"
    words = c.aligned_words(UUID)
    assert words and words[0].text == "Hello"
    dest = c.download_audio(clip, tmp_path / "a.mp3")
    assert dest.read_bytes() == b"ID3mp3data"
    assert SunoClient(None, session=sess).aligned_words(UUID) is None


def test_client_fallbacks():
    page = '<meta property="og:title" content="Song by Me | Suno"/>'
    sess = FakeSession({f"{suno.API}/api/clip/": FakeResp(403), "https://suno.com/song/": FakeResp(200, text=page)})
    clip = SunoClient(None, session=sess).get_clip(UUID)
    assert clip.title == "Song" and clip.audio_url == f"https://cdn1.suno.ai/{UUID}.mp3"
    # everything down: CDN defaults
    clip = SunoClient(None, session=FakeSession({})).get_clip(UUID)
    assert clip.audio_url.endswith(f"{UUID}.mp3") and clip.title == ""


def test_clerk_cookie_flow():
    sess = FakeSession({
        f"{suno.CLERK}/v1/client/sessions/sess_1/tokens": FakeResp(200, {"jwt": JWT}),
        f"{suno.CLERK}/v1/client": FakeResp(200, {"response": {"last_active_session_id": "sess_1"}}),
        f"{suno.API}/api/gen/{UUID}/aligned_lyrics/v2": lambda h: FakeResp(200, ALIGNED) if h.get("Authorization") == f"Bearer {JWT}" else FakeResp(401),
    })
    c = SunoClient("__client=abc; other=1", session=sess)
    assert c.aligned_words(UUID)[0].text == "Hello"
    assert any(call[2].get("Cookie") == "__client=abc" for call in sess.calls)


def _jwt(exp):
    import base64

    b = lambda d: base64.urlsafe_b64encode(json.dumps(d).encode()).decode().rstrip("=")  # noqa: E731
    return f"{b({'alg': 'RS256'})}.{b({'sub': 'user', 'exp': exp})}.c2ln"


def test_jwt_expired():
    from karaokey_analyzer.suno import jwt_expired

    assert jwt_expired(_jwt(1000), now=2000)
    assert jwt_expired(_jwt(2010), now=2000)  # within the leeway
    assert not jwt_expired(_jwt(5000), now=2000)
    assert not jwt_expired(JWT) and not jwt_expired("garbage")  # no exp / unreadable: let Suno decide


def test_signed_in_cookie_refreshes_expired_session():
    """`__client=..; __session=<expired jwt>` (from "Sign in to Suno") mints a fresh JWT from the client cookie."""
    stale = _jwt(1000)
    sess = FakeSession({
        f"{suno.CLERK}/v1/client/sessions/sess_1/tokens": FakeResp(200, {"jwt": JWT}),
        f"{suno.CLERK}/v1/client": FakeResp(200, {"response": {"last_active_session_id": "sess_1"}}),
        f"{suno.API}/api/gen/{UUID}/aligned_lyrics/v2": lambda h: FakeResp(200, ALIGNED) if h.get("Authorization") == f"Bearer {JWT}" else FakeResp(401),
    })
    c = SunoClient(f"__client=abc; __session={stale}", session=sess)
    assert c.aligned_words(UUID)[0].text == "Hello"
    assert any(call[2].get("Cookie") == "__client=abc" for call in sess.calls)
    # a still-valid session JWT is used as is, without asking Clerk
    fresh = _jwt(4102444800)
    c2 = SunoClient(f"__client=abc; __session={fresh}", session=FakeSession({}))
    assert c2.jwt == fresh


def test_rejects_html_error_page_and_falls_back(tmp_path):
    from karaokey_analyzer.audio import looks_like_audio

    bad = tmp_path / "b.mp3"
    bad.write_bytes(b"<html><body>Access denied</body></html>")
    assert not looks_like_audio(bad)
    good = tmp_path / "g.m4a"
    good.write_bytes(b"\x00\x00\x00\x20ftypM4A \x00\x00")
    assert looks_like_audio(good)


def test_official_download_flow_and_no_token_message(tmp_path):
    """Mirrors what suno.com's Download button does (observed 2026-12-05): the download API answers JSON with a
    signed S3 URL; the S3 URL must be fetched WITHOUT the bearer header. Logged-out media (m4a) is obfuscated."""
    s3 = "https://suno-data-uploads.s3.amazonaws.com/studio/uploads/x_paid_wm.mp3?Signature=abc&Expires=1"
    state = {"n": 0}

    def dl_api(headers):
        if headers.get("Authorization") != f"Bearer {JWT}":
            return FakeResp(401, {"detail": "Unauthorized"})
        state["n"] += 1
        r = FakeResp(200, {"status": "preparing"} if state["n"] == 1 else {"url": s3})
        r.headers["Content-Type"] = "application/json"
        return r

    def s3_get(headers):
        assert "Authorization" not in headers
        return FakeResp(200, content=b"ID3\x04real-mp3")

    sess = FakeSession({
        f"{suno.API}/api/clip/{UUID}": FakeResp(200, {**CLIP, "audio_url": "https://studio-api.prod.suno.com/api/forbidden"}),
        "https://suno.com/a/api/download/clip/": dl_api,
        "https://suno-data-uploads.s3.amazonaws.com/": s3_get,
        "https://cdn1.suno.ai/": FakeResp(403),
    })
    import karaokey_analyzer.suno as m
    m.time = __import__("time")
    c = SunoClient(JWT, session=sess)
    clip = c.get_clip(UUID)
    import time as _t
    orig = _t.sleep
    _t.sleep = lambda s: None
    try:
        dest = c.download_audio(clip, tmp_path / "a.mp3")
    finally:
        _t.sleep = orig
    assert dest.read_bytes().startswith(b"ID3")
    import pytest
    with pytest.raises(RuntimeError, match="signed-in"):
        SunoClient(None, session=sess).download_audio(clip, tmp_path / "b.mp3")
