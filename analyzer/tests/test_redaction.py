"""Secrets (Suno tokens, cookies, JWTs, signed-URL signatures) never survive redact() / redact_obj().

The cases in redaction_cases.json are shared with the Rust redaction tests (src-tauri/src/redact.rs)."""
import json
from pathlib import Path

import pytest

from karaokey_analyzer.util import redact, redact_obj, register_secret

CASES = json.loads((Path(__file__).parent / "redaction_cases.json").read_text(encoding="utf-8"))
JWT = CASES["jwt"]


@pytest.mark.parametrize("case", CASES["cases"], ids=lambda c: c["input"][:40])
def test_shared_cases(case):
    out = redact(case["input"])
    for s in case["absent"]:
        assert s not in out, out
    for s in case.get("present", []):
        assert s in out, out
    if case.get("exact"):
        assert out == case["input"]


def test_registered_secret_of_any_shape():
    register_secret("weird secret value 42!")
    assert "weird secret value 42!" not in redact("x weird secret value 42! y")


def test_redact_obj_blanks_secret_keys_and_scrubs_strings():
    params = {"jobId": "j1", "sunoToken": "opaque-token-value", "sunoUrl": "https://suno.com/song/abc",
              "headers": {"Authorization": f"Bearer {JWT}", "Cookie": "__session=abc123"},
              "notes": [f"got {JWT}"], "apiKey": "k-123456789", "libraryDir": "C:/Music/KaraOKEY", "emptyToken": "",
              "keyShift": 2}
    out = redact_obj(params)
    blob = json.dumps(out)
    for s in ("opaque-token-value", JWT, "abc123", "k-123456789"):
        assert s not in blob
    assert out["sunoUrl"] == "https://suno.com/song/abc" and out["libraryDir"] == "C:/Music/KaraOKEY"
    assert out["sunoToken"] == "[redacted]" and out["emptyToken"] == "" and out["keyShift"] == 2
    assert params["sunoToken"] == "opaque-token-value"  # input untouched
