"""Resumable + verified model downloads against a local HTTP server (Range support, dropped connections)."""
import hashlib
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from karaokey_analyzer.downloads import DownloadError, download_file, part_path
from karaokey_analyzer.util import Cancelled, Job

BLOB = bytes((i * 7919) % 251 for i in range(300_000))
SHA = hashlib.sha256(BLOB).hexdigest()


class _State:
    def __init__(self):
        self.requests: list[dict] = []
        self.drop_after: int | None = None  # close the first response after this many bytes
        self.ignore_range = False
        self.files: dict[str, bytes] = {"/blob.bin": BLOB}


@pytest.fixture()
def server():
    st = _State()

    class H(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *a):
            pass

        def do_GET(self):
            st.requests.append({"path": self.path, "range": self.headers.get("Range")})
            body = st.files.get(self.path.split("?")[0] if not self.path.startswith("/api/") else self.path)
            if body is None:
                self.send_response(404)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            start = 0
            rng = self.headers.get("Range")
            if rng and not st.ignore_range:
                start = int(rng.split("=")[1].split("-")[0])
                if start >= len(body):
                    self.send_response(416)
                    self.send_header("Content-Range", f"bytes */{len(body)}")
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                self.send_response(206)
                self.send_header("Content-Range", f"bytes {start}-{len(body) - 1}/{len(body)}")
            else:
                self.send_response(200)
            chunk = body[start:]
            self.send_header("Content-Length", str(len(chunk)))
            self.end_headers()
            if st.drop_after is not None:
                n, st.drop_after = st.drop_after, None
                self.wfile.write(chunk[:n])
                self.wfile.flush()
                self.close_connection = True
                return
            self.wfile.write(chunk)

    httpd = ThreadingHTTPServer(("127.0.0.1", 0), H)
    t = threading.Thread(target=httpd.serve_forever, daemon=True)
    t.start()
    st.url = f"http://127.0.0.1:{httpd.server_address[1]}"
    yield st
    httpd.shutdown()


def test_download_verifies_and_reports_progress(server, tmp_path):
    seen = []
    dest = download_file(server.url + "/blob.bin", tmp_path / "m" / "model.bin", size=len(BLOB), sha256=SHA,
                         progress=lambda d, t: seen.append((d, t)))
    assert dest.read_bytes() == BLOB and not part_path(dest).exists()
    assert seen[-1] == (len(BLOB), len(BLOB)) and all(t == len(BLOB) for _, t in seen)
    # already complete: no new request
    n = len(server.requests)
    download_file(server.url + "/blob.bin", dest, size=len(BLOB), sha256=SHA)
    assert len(server.requests) == n


def test_resumes_after_dropped_connection(server, tmp_path):
    import karaokey_analyzer.downloads as D

    server.drop_after = 100_000
    dest = download_file(server.url + "/blob.bin", tmp_path / "model.bin", sha256=SHA, session=None)
    assert dest.read_bytes() == BLOB
    ranges = [r["range"] for r in server.requests]
    assert ranges[0] is None
    # whole chunks written before the drop are kept: the retry asks only for the rest
    server.requests.clear()
    server.drop_after = D.CHUNK + 1000
    dest2 = download_file(server.url + "/blob.bin", tmp_path / "model2.bin", sha256=SHA)
    assert dest2.read_bytes() == BLOB
    assert [r["range"] for r in server.requests] == [None, f"bytes={D.CHUNK}-"]


def test_resumes_existing_part_file_and_handles_servers_without_range(server, tmp_path):
    dest = tmp_path / "model.bin"
    part_path(dest).write_bytes(BLOB[:123_456])
    download_file(server.url + "/blob.bin", dest, size=len(BLOB), sha256=SHA)
    assert dest.read_bytes() == BLOB and server.requests[-1]["range"] == "bytes=123456-"
    # a server that ignores Range (200): start over instead of appending garbage
    dest2 = tmp_path / "model2.bin"
    part_path(dest2).write_bytes(BLOB[:5000])
    server.ignore_range = True
    download_file(server.url + "/blob.bin", dest2, sha256=SHA)
    assert dest2.read_bytes() == BLOB


def test_cancel_keeps_part_for_resume(server, tmp_path):
    dest = tmp_path / "model.bin"
    job = Job("dl")
    calls = {"n": 0}

    def check():
        calls["n"] += 1
        if calls["n"] == 2:
            job.cancel()
        job.check()

    with pytest.raises(Cancelled):
        download_file(server.url + "/blob.bin", dest, check=check)
    have = part_path(dest).stat().st_size
    assert 0 < have < len(BLOB) and not dest.exists()
    download_file(server.url + "/blob.bin", dest, sha256=SHA)
    assert dest.read_bytes() == BLOB and server.requests[-1]["range"] == f"bytes={have}-"


def test_checksum_and_size_mismatch(server, tmp_path):
    with pytest.raises(DownloadError) as e:
        download_file(server.url + "/blob.bin", tmp_path / "a.bin", sha256="0" * 64)
    assert e.value.code == "checksum" and not part_path(tmp_path / "a.bin").exists()
    with pytest.raises(DownloadError) as e:
        download_file(server.url + "/blob.bin", tmp_path / "b.bin", size=10)
    assert e.value.code == "size"
    with pytest.raises(DownloadError) as e:
        download_file(server.url + "/missing.bin", tmp_path / "c.bin")
    assert "HTTP 404" in str(e.value) and "/missing.bin" in str(e.value)


def test_unreachable_host_names_the_url(tmp_path):
    url = "http://127.0.0.1:9/never/model.onnx"  # discard port: connection refused
    with pytest.raises(DownloadError) as e:
        download_file(url, tmp_path / "x.bin", retries=0)
    msg = str(e.value)
    assert e.value.code == "network" and url in msg and "proxy or firewall" in msg


def test_models_download_from_hf_mirror_with_progress(server, tmp_path, monkeypatch):
    """MMS aligner files listed by the HF tree API (sizes + LFS sha256), downloaded with byte progress."""
    import karaokey_analyzer.models as M
    from karaokey_analyzer.align import MMS_REPO, mms_model_dir

    cfg = b'{"model_type": "wav2vec2"}'
    server.files[f"/{MMS_REPO}/resolve/main/model.safetensors"] = BLOB
    server.files[f"/{MMS_REPO}/resolve/main/config.json"] = cfg
    server.files[f"/api/models/{MMS_REPO}/tree/main?recursive=true"] = json.dumps([
        {"type": "file", "path": "config.json", "size": len(cfg)},
        {"type": "file", "path": "model.safetensors", "size": len(BLOB), "lfs": {"oid": SHA, "size": len(BLOB)}},
        {"type": "file", "path": "README.md", "size": 3},
    ]).encode()
    monkeypatch.setenv("HF_ENDPOINT", server.url)
    real = M._spec

    def spec():
        out = real()
        for m in out:
            m["available"] = m["name"] == "mms-300m-forced-aligner"
            if m["available"]:
                m["installed"] = (mms_model_dir() / "config.json").exists()
        return out

    monkeypatch.setattr(M, "_spec", spec)
    events = []
    out = M.download_models(["mms-300m-forced-aligner"], Job("models", events.append))
    assert out["errors"] == {}, out["errors"]
    assert (mms_model_dir() / "model.safetensors").read_bytes() == BLOB
    assert not (mms_model_dir() / "README.md").exists()
    byte_ev = [e for e in events if "modelBytes" in e and e.get("file")]
    assert byte_ev and byte_ev[-1]["modelBytes"] == len(BLOB) + len(cfg) and byte_ev[-1]["modelTotal"] == len(BLOB) + len(cfg)
    assert all("speed" in e and "eta" in e for e in byte_ev)
    assert events[-1]["stage"] == "done"
    by = {m["name"]: m for m in out["models"]}
    assert by["mms-300m-forced-aligner"]["installed"] is True


def test_models_unreachable_hf_reports_url_and_retry_state(tmp_path, monkeypatch):
    import karaokey_analyzer.models as M

    monkeypatch.setenv("HF_ENDPOINT", "http://127.0.0.1:9")
    real = M._spec

    def spec():
        out = real()
        for m in out:
            m["available"] = m["name"] == "rmvpe"
            if m["available"]:
                m["installed"] = False
        return out

    monkeypatch.setattr(M, "_spec", spec)
    monkeypatch.setattr("karaokey_analyzer.downloads.time.sleep", lambda s: None)
    out = M.download_models(["rmvpe"], Job("m"))
    err = out["errors"]["rmvpe"]
    assert "http://127.0.0.1:9/lj1995/VoiceConversionWebUI/resolve/main/rmvpe.onnx" in err and "firewall" in err
    row = {m["name"]: m for m in out["models"]}["rmvpe"]
    assert row["errorCode"] == "network" and row["errorUrl"].endswith("rmvpe.onnx")
    M._last_errors.clear()


def test_part_bytes_reported_for_resume(tmp_path, monkeypatch):
    import karaokey_analyzer.models as M
    from karaokey_analyzer.f0 import rmvpe_model_path

    p = part_path(rmvpe_model_path())
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_bytes(b"x" * 1000)
    try:
        row = {m["name"]: m for m in M.list_models()["models"]}["rmvpe"]
        assert row["partialBytes"] == 1000 and row["sizeBytes"] > 0
    finally:
        p.unlink()
