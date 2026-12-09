"""CI helper for the real-model lyrics test (.github/workflows/analyzer-windows.yml).

  python tests/ci_lyrics.py song <speech.wav> <out_dir>     speech (Windows SAPI voice reading the lyrics) + the
                                                            synthetic backing band of en-male-128 -> out_dir/song.wav
  python tests/ci_lyrics.py score <result.json|lyrics.txt> <truth.txt> [label]   word error rate, markdown line;
                                                            exit 1 when WER > 25 %
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

import numpy as np


def make_song(speech_wav: str, out_dir: str) -> dict:
    from karaokey_analyzer.audio import load_audio, resample, save_wav
    from karaokey_analyzer.synthsong import make_song as synth

    sp, sr = load_audio(speech_wav)
    band = synth("en-male-128")
    backing = band.mix - band.vocals
    backing = resample(backing, band.sr, sr)
    lead = int(3.0 * sr)
    n = lead + len(sp) + int(2.0 * sr)
    backing = np.resize(backing, n)  # loop the band under the whole song
    voice = np.zeros(n, np.float32)
    voice[lead:lead + len(sp)] = sp
    rms = lambda x: float(np.sqrt(np.mean(x[np.abs(x) > 1e-4] ** 2))) if np.any(np.abs(x) > 1e-4) else 1.0  # noqa: E731
    backing = backing * (rms(voice) / rms(backing)) * 10 ** (-4 / 20)  # band 4 dB under the voice, like a pop mix
    mix = voice + backing
    mix = mix / max(1e-6, float(np.max(np.abs(mix)))) * 0.9
    d = Path(out_dir)
    d.mkdir(parents=True, exist_ok=True)
    save_wav(d / "song.wav", mix.astype(np.float32), sr)
    return {"song": str(d / "song.wav"), "durationSec": round(n / sr, 1)}


def main() -> int:
    from karaokey_analyzer.bench import word_error_rate

    cmd = sys.argv[1]
    if cmd == "song":
        print(json.dumps(make_song(sys.argv[2], sys.argv[3])))
        return 0
    src, truth = Path(sys.argv[2]), Path(sys.argv[3]).read_text(encoding="utf-8")
    label = sys.argv[4] if len(sys.argv) > 4 else src.name
    text = src.read_text(encoding="utf-8")
    if src.suffix == ".json":
        text = json.loads(text)["lyrics"]
    r = word_error_rate(truth, text)
    print(f"| {label} | {r['wer'] * 100:.1f} % | {r['ref']} | {r['sub']} / {r['del']} / {r['ins']} |")
    return 0 if r["wer"] <= 0.25 else 1


if __name__ == "__main__":
    sys.exit(main())
