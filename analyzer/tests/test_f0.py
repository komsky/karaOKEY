import numpy as np
import pytest

from karaokey_analyzer.f0 import compute_f0


@pytest.mark.parametrize("engine", ["swift", "yin"])
def test_f0_engines_on_tones(engine):
    sr = 44100
    parts = []
    for midi, dur in [(57, 0.6), (0, 0.3), (64, 0.6), (69, 0.6)]:
        t = np.arange(int(sr * dur)) / sr
        if midi == 0:
            parts.append(np.zeros_like(t))
            continue
        f = 440 * 2 ** ((midi - 69) / 12)
        parts.append(sum(0.3 / h * np.sin(2 * np.pi * f * h * t) for h in range(1, 5)))
    audio = np.concatenate(parts).astype(np.float32)
    tr = compute_f0(audio, sr, engine)
    assert tr.hop == 0.01 and len(tr.hz) == int(np.ceil(len(audio) / sr / 0.01))
    m = tr.midi()
    assert np.nanmedian(m[10:50]) == pytest.approx(57, abs=0.3)
    assert np.all(tr.hz[65:85] == 0)  # silence unvoiced
    assert np.nanmedian(m[100:140]) == pytest.approx(64, abs=0.3)
    assert np.nanmedian(m[160:200]) == pytest.approx(69, abs=0.3)
