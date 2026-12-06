"""Model-free vocal features at the 10 ms f0 grid: spectral-flux onsets, vocal-band energy, and a
background-suppressing "vocal enhancer" for the full mix (HPSS + stationary-accompaniment removal)."""
from __future__ import annotations

from dataclasses import dataclass

import numpy as np
from scipy import ndimage, signal

from .audio import resample

SR = 16000
HOP = 160  # 10 ms
NFFT = 512


def stft16(audio: np.ndarray, sr: int) -> tuple[np.ndarray, np.ndarray]:
    """Complex STFT at 16 kHz, frames centred on k * 10 ms. Returns (Z[frames, bins], freqs)."""
    a = resample(np.asarray(audio, np.float32), sr, SR)
    f, _, Z = signal.stft(a, SR, window="hann", nperseg=NFFT, noverlap=NFFT - HOP, boundary="zeros", padded=True)
    n = int(np.ceil(len(a) / HOP))
    return Z.T[:n], f


def vocal_enhance(audio: np.ndarray, sr: int, back_sec: float = 4.0, pct: float = 10.0, over: float = 1.5) -> np.ndarray:
    """Suppress drums (percussive part of HPSS) and sustained accompaniment (pads/bass: per-bin running
    median over a few seconds) to get a vocal-dominant 16 kHz signal from a full mix. Cheap and model-free."""
    Z, f = stft16(audio, sr)
    S = np.abs(Z).astype(np.float32)
    H = ndimage.median_filter(S, size=(17, 1), mode="nearest")  # along time
    P = ndimage.median_filter(S, size=(1, 17), mode="nearest")  # along frequency
    mh = H ** 2 / (H ** 2 + P ** 2 + 1e-12)
    Sh = S * mh
    # stationary background: running median over back_sec (on a 4x decimated time axis for speed)
    dec = 4
    k = max(3, int(back_sec / 0.01 / dec) | 1)
    B = ndimage.percentile_filter(Sh[::dec], pct, size=(k, 1), mode="nearest")
    B = np.repeat(B, dec, axis=0)[: len(S)]
    V = np.maximum(Sh - over * B, 0.0)
    mask = V / (S + 1e-9)
    band = (f >= 90) & (f <= 7000)
    mask[:, ~band] = 0.0
    mask = ndimage.uniform_filter(mask, size=(3, 3))
    _, x = signal.istft((Z * mask).T, SR, window="hann", nperseg=NFFT, noverlap=NFFT - HOP)
    return x.astype(np.float32)


@dataclass
class VocalFeatures:
    hop: float
    onset: np.ndarray  # spectral-flux onset strength, ~0..1
    energy_db: np.ndarray  # vocal-band energy relative to the loud frames (0 dB = loud singing)

    def peaks(self, min_gap: float = 0.05, thr: float = 0.06) -> tuple[np.ndarray, np.ndarray]:
        """Onset peaks: (times, strengths 0..1)."""
        e = self.onset
        w = max(1, int(round(min_gap / self.hop)))
        mx = ndimage.maximum_filter1d(e, 2 * w + 1)
        avg = ndimage.uniform_filter1d(e, int(round(0.2 / self.hop)) | 1)
        idx = np.where((e == mx) & (e > thr) & (e > avg + 0.02))[0]
        return idx * self.hop - self.hop / 2, np.clip(e[idx], 0, 1)


def vocal_features(audio: np.ndarray, sr: int) -> VocalFeatures:
    Z, f = stft16(audio, sr)
    S = np.abs(Z)
    band = (f >= 80) & (f <= 7500)
    Sb = S[:, band]
    pw = (Sb ** 2).sum(axis=1)
    ref = np.percentile(pw, 95) + 1e-12
    energy_db = 10 * np.log10(pw / ref + 1e-10)
    # log-compressed SuperFlux: compare with a frequency-max-filtered frame 20 ms earlier (vibrato-robust)
    L = np.log1p(Sb / (np.sqrt(ref / Sb.shape[1]) * 0.05 + 1e-12))
    Lref = ndimage.maximum_filter1d(L, 3, axis=1)
    d = np.zeros_like(L)
    d[2:] = L[2:] - Lref[:-2]
    flux = np.maximum(d, 0).sum(axis=1)
    # ignore flux in near-silent frames (reverb noise, bleed)
    flux *= np.clip((energy_db + 45) / 15, 0, 1)
    norm = np.percentile(flux[flux > 0], 98) if np.any(flux > 0) else 1.0
    onset = np.clip(flux / (norm + 1e-9), 0, 1.5)
    return VocalFeatures(HOP / SR, onset, energy_db)


def harmonic_flux(audio: np.ndarray, sr: int, hz: np.ndarray, n_harm: int = 12, fmax: float = 5000.0) -> np.ndarray:
    """Spectral flux measured only on the bins of the current f0's harmonics: re-articulations of the voice
    (new syllable, same note) light up, broadband drum hits mostly do not. 0..~1 at the 10 ms grid."""
    Z, f = stft16(audio, sr)
    S = np.abs(Z)
    T = min(len(S), len(hz))
    if T < 3:
        return np.zeros(len(hz))
    ref = np.percentile((S ** 2).sum(axis=1), 95) / S.shape[1] + 1e-12
    L = np.log1p(S[:T] / (np.sqrt(ref) * 0.05))
    Lref = ndimage.maximum_filter1d(L, 3, axis=1)
    h = np.asarray(hz[:T], float)
    # use the f0 of the frame (or of the next voiced frame: the onset frame itself may be unvoiced yet)
    hv = h.copy()
    nxt = np.where(h > 0, h, 0)
    for k in range(1, 4):
        sh = np.r_[h[k:], np.zeros(k)]
        hv = np.where(hv > 0, hv, sh)
    df = f[1] - f[0]
    ks = np.arange(1, n_harm + 1)
    bins = np.rint(hv[:, None] * ks[None, :] / df).astype(int)
    valid = (hv[:, None] > 0) & (hv[:, None] * ks[None, :] < fmax)
    bins = np.clip(bins, 0, L.shape[1] - 1)
    rows = np.arange(T)[:, None]
    cur = L[rows, bins]
    prev = Lref[np.maximum(rows - 2, 0), bins]
    d = np.where(valid, np.maximum(cur - prev, 0), 0.0)
    flux = d.sum(axis=1) / np.maximum(valid.sum(axis=1), 1)
    out = np.zeros(len(hz))
    out[:T] = flux
    pos = out[out > 0]
    norm = np.percentile(pos, 98) if len(pos) else 1.0
    del nxt
    return np.clip(out / (norm + 1e-9), 0, 1.5)
