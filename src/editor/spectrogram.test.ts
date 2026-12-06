import { describe, expect, it } from "vitest";
import { pitchFromF0 } from "./model";
import { ROWS_PER_SEMI, SPEC_HI, SPEC_ROWS, computeSpectrogram, decimate, f0ForSpans, fft, rowHz, spectroPalette } from "./spectrogram";

const sine = (hz: number, sec: number, sr = 44100, from = 0) => {
  const s = new Float32Array(Math.round(sec * sr));
  for (let i = Math.round(from * sr); i < s.length; i++) s[i] = 0.5 * Math.sin((2 * Math.PI * hz * i) / sr);
  return s;
};

describe("spectrogram", () => {
  it("fft finds a pure tone bin", () => {
    const n = 256;
    const re = new Float32Array(n);
    const im = new Float32Array(n);
    for (let i = 0; i < n; i++) re[i] = Math.cos((2 * Math.PI * 10 * i) / n);
    fft(re, im);
    const mag = Array.from(re, (r, i) => Math.hypot(r, im[i]));
    expect(mag.indexOf(Math.max(...mag.slice(0, n / 2)))).toBe(10);
    expect(mag[10]).toBeCloseTo(n / 2, 1);
  });
  it("decimates 44.1k to 22.05k", () => {
    const d = decimate(new Float32Array(44100), 44100);
    expect(d.sampleRate).toBe(22050);
    expect(d.samples.length).toBe(22050);
  });
  it("rows are MIDI-aligned and a 440 Hz tone peaks on the A4 row, only where it sounds", () => {
    expect(rowHz((SPEC_HI - 69) * ROWS_PER_SEMI)).toBeCloseTo(440, 6);
    const spec = computeSpectrogram(sine(440, 2, 44100, 1), 44100, 0.01);
    expect(spec.rows).toBe(SPEC_ROWS);
    expect(spec.cols).toBe(200);
    const col = (c: number) => Array.from({ length: spec.rows }, (_, r) => spec.data[r * spec.cols + c]);
    const loud = col(150);
    const peak = loud.indexOf(Math.max(...loud));
    expect(Math.abs(peak - (SPEC_HI - 69) * ROWS_PER_SEMI)).toBeLessThanOrEqual(1);
    expect(Math.max(...loud)).toBeGreaterThan(240);
    expect(Math.max(...col(40))).toBeLessThan(20); // silence before the tone
  });
  it("palette is transparent at silence and opaque at peak", () => {
    const p = spectroPalette();
    expect(p[3]).toBe(0);
    expect(p[255 * 4 + 3]).toBe(255);
  });
});

describe("in-browser f0 (pitchy)", () => {
  it("detects a 220 Hz tone (MIDI 57) over the requested span only", () => {
    const s = sine(220, 3);
    const f = f0ForSpans(s, 44100, [{ start: 1, end: 1.5 }]);
    expect(pitchFromF0(f, 1, 1.5)).toBeCloseTo(57, 0);
    expect(Number.isNaN(f.midi[50])).toBe(true);
  });
});
