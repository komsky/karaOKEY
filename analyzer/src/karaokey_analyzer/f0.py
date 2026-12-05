"""Reference vocal f0 at a fixed 10 ms hop. SwiftF0 (default, bundled ONNX) > RMVPE (optional) > numpy YIN."""
from __future__ import annotations

import logging
import os
from dataclasses import dataclass
from pathlib import Path

import numpy as np

from .audio import resample
from .util import models_dir

log = logging.getLogger(__name__)

HOP = 0.01
SR16 = 16000


@dataclass
class F0Track:
    hop: float
    hz: np.ndarray  # 0 = unvoiced
    engine: str

    @property
    def voiced(self) -> np.ndarray:
        return self.hz > 0

    def midi(self) -> np.ndarray:
        out = np.full(len(self.hz), np.nan)
        v = self.hz > 0
        out[v] = 69.0 + 12.0 * np.log2(self.hz[v] / 440.0)
        return out

    def frames(self, start: float, end: float) -> slice:
        a = max(0, int(round(start / self.hop)))
        b = min(len(self.hz), max(a, int(round(end / self.hop))))
        return slice(a, b)

    def save(self, path: Path) -> None:
        np.savez_compressed(path, hop=self.hop, hz=self.hz.astype(np.float32), engine=self.engine)

    @classmethod
    def load(cls, path: Path) -> "F0Track":
        d = np.load(path, allow_pickle=False)
        return cls(float(d["hop"]), d["hz"].astype(np.float64), str(d["engine"]))


def rmvpe_model_path() -> Path:
    return models_dir() / "rmvpe" / "rmvpe.onnx"


def available_engines() -> list[str]:
    eng = []
    try:
        import swift_f0  # noqa: F401

        eng.append("swift-f0")
    except Exception:
        pass
    try:
        import rmvpe_onnx  # noqa: F401

        if rmvpe_model_path().exists():
            eng.append("rmvpe")
    except Exception:
        pass
    eng.append("yin")
    return eng


def compute_f0(audio: np.ndarray, sr: int, engine: str | None = None) -> F0Track:
    """audio: mono float32. Returns a 10 ms track covering the whole signal."""
    engine = (engine or os.environ.get("KARAOKEY_F0") or "auto").lower()
    a16 = resample(audio, sr, SR16)
    n_out = int(np.ceil(len(a16) / SR16 / HOP))
    order = {"auto": ["swift-f0", "yin"], "swift": ["swift-f0", "yin"], "swift-f0": ["swift-f0", "yin"],
             "rmvpe": ["rmvpe", "swift-f0", "yin"], "yin": ["yin"]}.get(engine, ["swift-f0", "yin"])
    if engine == "auto" and "rmvpe" in available_engines() and os.environ.get("KARAOKEY_F0_AUTO_RMVPE", "1") == "1":
        order = ["rmvpe", "swift-f0", "yin"]
    last: Exception | None = None
    for eng in order:
        try:
            if eng == "swift-f0":
                t, hz, conf, loud = _swift(a16)
                thr = 0.5
            elif eng == "rmvpe":
                t, hz, conf, loud = _rmvpe(a16)
                thr = 0.1
            else:
                t, hz, conf, loud = _yin(a16)
                thr = 0.5
            track = _to_grid(t, hz, conf, loud, thr, n_out)
            log.info("f0 via %s: %d frames, %.0f%% voiced", eng, len(track), 100 * float(np.mean(track > 0)) if len(track) else 0)
            return F0Track(HOP, track, eng)
        except Exception as e:  # pragma: no cover - engine availability
            last = e
            log.warning("f0 engine %s failed: %s", eng, e)
    raise RuntimeError(f"no f0 engine worked: {last}")


def _swift(a16: np.ndarray):
    from swift_f0 import SwiftF0

    det = SwiftF0()
    res = det.detect(a16, SR16, fmin=60.0, fmax=1400.0)
    return res.timestamps, res.pitch_hz, res.confidence, res.loudness_db


def _rmvpe(a16: np.ndarray):
    from rmvpe_onnx import RMVPE

    from .device import pick_device

    dev = pick_device()
    try:
        model = RMVPE(model_path=str(rmvpe_model_path()), device=dev)
    except Exception:
        model = RMVPE(model_path=str(rmvpe_model_path()), device="cpu")
    chunk = SR16 * 30
    ts, fs, cs = [], [], []
    for off in range(0, len(a16), chunk):
        seg = a16[off: off + chunk]
        if len(seg) < 1600:
            break
        t, f, c, _ = model.predict(seg, SR16)
        ts.append(t + off / SR16)
        fs.append(f)
        cs.append(c)
    t, f, c = np.concatenate(ts), np.concatenate(fs), np.concatenate(cs)
    return t, f, c, _loudness(a16, t)


def _loudness(a16: np.ndarray, t: np.ndarray) -> np.ndarray:
    win = 512
    idx = np.clip((t * SR16).astype(int), 0, max(0, len(a16) - 1))
    sq = np.concatenate([[0.0], np.cumsum(a16.astype(np.float64) ** 2)])
    lo = np.clip(idx - win // 2, 0, len(a16))
    hi = np.clip(idx + win // 2, 0, len(a16))
    rms = np.sqrt((sq[hi] - sq[lo]) / np.maximum(1, hi - lo))
    return 20 * np.log10(np.maximum(rms, 1e-7))


def _yin(a16: np.ndarray, fmin: float = 70.0, fmax: float = 1000.0):
    """Vectorised YIN (cumulative mean normalised difference) at 10 ms hop; dependency-free fallback."""
    hop = 160
    w = 1024
    tau_min, tau_max = int(SR16 / fmax), min(int(SR16 / fmin), w // 2 - 1)
    pad = np.concatenate([a16, np.zeros(w)]).astype(np.float64)
    n = max(1, len(a16) // hop)
    hz = np.zeros(n)
    conf = np.zeros(n)
    batch = 2048
    for b0 in range(0, n, batch):
        idx = np.arange(b0, min(n, b0 + batch)) * hop
        frames = pad[idx[:, None] + np.arange(w)[None, :]]
        frames -= frames.mean(axis=1, keepdims=True)
        F = np.fft.rfft(frames, 2 * w)
        ac = np.fft.irfft(F * np.conj(F))[:, : w // 2]
        sq = np.cumsum(frames ** 2, axis=1)
        half = w // 2
        e0 = sq[:, half - 1]
        # energy of frame[tau: tau+half]
        e_tau = sq[:, np.arange(half) + half - 1] - np.concatenate([np.zeros((len(idx), 1)), sq[:, : half - 1]], axis=1)
        d = e0[:, None] + e_tau - 2 * ac
        d[:, 0] = 0
        cm = np.cumsum(d[:, 1:], axis=1)
        cmndf = np.ones_like(d)
        cmndf[:, 1:] = d[:, 1:] * np.arange(1, half) / np.maximum(cm, 1e-12)
        sub = cmndf[:, tau_min:tau_max]
        below = sub < 0.15
        first = np.where(below.any(axis=1), below.argmax(axis=1), sub.argmin(axis=1))
        # walk to local minimum
        rows = np.arange(len(idx))
        for _ in range(8):
            nxt = np.minimum(first + 1, sub.shape[1] - 1)
            better = sub[rows, nxt] < sub[rows, first]
            first = np.where(better, nxt, first)
        best = sub[rows, first]
        tau = first + tau_min
        # parabolic interpolation
        l = cmndf[rows, np.maximum(tau - 1, 1)]
        r = cmndf[rows, np.minimum(tau + 1, half - 1)]
        c = cmndf[rows, tau]
        denom = l + r - 2 * c
        shift = np.where(np.abs(denom) > 1e-12, 0.5 * (l - r) / np.where(np.abs(denom) > 1e-12, denom, 1), 0)
        hz[b0: b0 + len(idx)] = SR16 / (tau + np.clip(shift, -1, 1))
        conf[b0: b0 + len(idx)] = np.clip(1.0 - best, 0, 1)
    t = (np.arange(n) * hop + w / 2) / SR16
    loud = _loudness(a16, t)
    conf = np.where(conf > 0.8, conf, conf * 0.5)  # YIN conf ~0.85+ for clean voiced frames
    return t, hz, conf, loud


def _to_grid(t, hz, conf, loud, thr: float, n_out: int) -> np.ndarray:
    t = np.asarray(t, float)
    hz = np.asarray(hz, float)
    conf = np.asarray(conf, float)
    loud = np.asarray(loud, float)
    voiced = (conf >= thr) & (hz > 40) & np.isfinite(hz)
    if len(loud) and np.any(voiced):
        ref = np.percentile(loud[voiced], 95)
        voiced &= loud > ref - 40.0  # bleed / reverb tails in separated stems
    grid = np.arange(n_out) * HOP
    if not np.any(voiced) or len(t) < 2:
        return np.zeros(n_out)
    # voicing: nearest source frame
    src_idx = np.clip(np.searchsorted(t, grid), 0, len(t) - 1)
    prev_idx = np.clip(src_idx - 1, 0, len(t) - 1)
    nearest = np.where(np.abs(t[prev_idx] - grid) <= np.abs(t[src_idx] - grid), prev_idx, src_idx)
    v_grid = voiced[nearest]
    # pitch: interpolate log2(hz) over voiced source frames
    vt, vl = t[voiced], np.log2(hz[voiced])
    lg = np.interp(grid, vt, vl)
    out = np.where(v_grid, 2.0 ** lg, 0.0)
    out = _median_voiced(out, 5)
    out = _drop_short(out, 4)
    return out


def _median_voiced(hz: np.ndarray, k: int) -> np.ndarray:
    from scipy.ndimage import median_filter

    v = hz > 0
    if not v.any():
        return hz
    m = np.where(v, 69 + 12 * np.log2(np.where(v, hz, 1.0) / 440.0), np.nan)
    # fill nan with nearest-ish so the filter does not pull to 0
    filled = m.copy()
    idx = np.where(v)[0]
    filled[~v] = np.interp(np.where(~v)[0], idx, m[idx])
    sm = median_filter(filled, size=k, mode="nearest")
    return np.where(v, 440.0 * 2 ** ((sm - 69) / 12), 0.0)


def _drop_short(hz: np.ndarray, min_frames: int) -> np.ndarray:
    v = hz > 0
    out = hz.copy()
    i = 0
    n = len(v)
    while i < n:
        if v[i]:
            j = i
            while j < n and v[j]:
                j += 1
            if j - i < min_frames:
                out[i:j] = 0
            i = j
        else:
            i += 1
    return out
