import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent))


@pytest.fixture(autouse=True)
def _models_tmp(tmp_path_factory, monkeypatch):
    monkeypatch.setenv("KARAOKEY_MODELS", str(tmp_path_factory.getbasetemp() / "models"))
    monkeypatch.setenv("HF_HUB_OFFLINE", "1")
    monkeypatch.delenv("SUNO_TOKEN", raising=False)  # a developer's real token must never leak into tests


@pytest.fixture(scope="session")
def synth_song(tmp_path_factory):
    import synth

    d = tmp_path_factory.mktemp("synth")
    audio, truth = synth.synth()
    synth.write(d / "song.wav", audio)
    synth.write(d / "vocals.wav", audio)
    (d / "lyrics.txt").write_text(synth.LYRICS, encoding="utf-8")
    return d, truth
