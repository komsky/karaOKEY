from karaokey_analyzer.models import download_models, list_models
from karaokey_analyzer.util import Job


def test_models_report_and_download_without_extras(monkeypatch):
    import karaokey_analyzer.models as M

    real = M._spec

    def spec():  # pretend no optional extra is installed so nothing hits the (blocked) network
        out = real()
        for m in out:
            if m["name"] != "swift-f0":
                m["available"] = False
        return out

    monkeypatch.setattr(M, "_spec", spec)
    r = list_models()
    by = {m["name"]: m for m in r["models"]}
    assert by["swift-f0"]["installed"] is True and by["swift-f0"]["sizeMb"] > 0
    assert set(by) >= {"mel-band-roformer-vocals", "htdemucs", "mms-300m-forced-aligner", "rmvpe"}
    events = []
    out = download_models(None, Job("m", events.append))
    assert out["errors"] == {} and "mms-300m-forced-aligner" in out["unavailable"]
    assert events[-1]["stage"] == "done" and events[-1]["jobId"] == "m"


def test_optional_models_are_listed_but_not_in_download_all(monkeypatch):
    import karaokey_analyzer.models as M

    r = list_models()
    by = {m["name"]: m for m in r["models"]}
    assert by["qwen3-asr-1.7b"]["task"] == "asr" and by["qwen3-asr-1.7b"]["optional"] is False
    assert by["qwen3-asr-0.6b"]["optional"] is True
    assert by["mel-band-roformer-karaoke"]["optional"] and by["mdx-net-voc-ft"]["optional"]
    assert by["swift-f0"]["optional"] is False
    asked = []
    real = M._spec

    def spec():
        out = real()
        for m in out:
            m["available"] = m["name"] != "swift-f0"
            m["installed"] = False
        return out

    monkeypatch.setattr(M, "_spec", spec)
    monkeypatch.setattr(M, "_plan", lambda m, session=None: asked.append(m["name"]) or [])
    download_models(None, Job("m", lambda e: None))
    assert "qwen3-asr-1.7b" in asked and "mel-band-roformer-vocals" in asked
    assert not {"qwen3-asr-0.6b", "mel-band-roformer-karaoke", "mdx-net-voc-ft"} & set(asked)
    asked.clear()
    download_models(["mel-band-roformer-karaoke"], Job("m", lambda e: None))
    assert asked == ["mel-band-roformer-karaoke"]


def test_separation_profiles(monkeypatch):
    from karaokey_analyzer import separate as S

    monkeypatch.delenv("KARAOKEY_SEPARATION", raising=False)
    monkeypatch.delenv("KARAOKEY_SEPARATION_MODEL", raising=False)
    assert S.model_candidates() == [S.ROFORMER, S.DEMUCS]
    assert S.model_candidates("karaoke") == [S.KARAOKE, S.ROFORMER, S.DEMUCS]
    assert S.model_candidates("fast") == [S.FAST, S.ROFORMER, S.DEMUCS]
    assert S.model_candidates("bogus") == [S.ROFORMER, S.DEMUCS]
    monkeypatch.setenv("KARAOKEY_SEPARATION", "karaoke")
    assert S.model_candidates()[0] == S.KARAOKE


def test_separation_retries_on_cpu_after_a_gpu_failure(monkeypatch, tmp_path):
    from karaokey_analyzer import separate as S

    calls = []

    class Sep:
        def __init__(self, accel):
            self.accel = accel

        def load_model(self, model_filename):
            self.model = model_filename

        def separate(self, path, custom_output_names=None):
            calls.append((self.model, self.accel))
            if self.accel:
                raise RuntimeError("UR_RESULT_ERROR_OUT_OF_DEVICE_MEMORY")
            work = tmp_path / "out" / "work"
            for n in ("vocals", "instrumental"):
                (work / f"{n}.wav").write_bytes(b"RIFF")
            return [str(work / "vocals.wav"), str(work / "instrumental.wav")]

    monkeypatch.setattr(S, "separator_available", lambda: True)
    monkeypatch.setattr(S, "accelerated", lambda: True)
    monkeypatch.setattr(S, "_make_separator", lambda work, accelerate=True: Sep(accelerate))
    v, i, name = S.separate(tmp_path / "song.wav", tmp_path / "out", profile="karaoke")
    assert calls == [(S.KARAOKE, True), (S.KARAOKE, False)]
    assert name == S.KARAOKE.rsplit(".", 1)[0] and v.exists() and i.exists()


def test_torch_device(monkeypatch):
    from karaokey_analyzer import device

    monkeypatch.setenv("KARAOKEY_DEVICE", "cpu")
    monkeypatch.delenv("KARAOKEY_TORCH_DEVICE", raising=False)
    assert device.torch_device() == "cpu"
    monkeypatch.setenv("KARAOKEY_TORCH_DEVICE", "xpu")
    assert device.torch_device() == "xpu"
    monkeypatch.delenv("KARAOKEY_DEVICE")
    monkeypatch.delenv("KARAOKEY_TORCH_DEVICE")
    assert device.torch_device() in ("cpu", "cuda", "xpu")
