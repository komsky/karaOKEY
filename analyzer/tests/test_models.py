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
