import { describe, expect, it } from "vitest";
import { wsolaStretch } from "./stretch";
import { PitchDetectorCore } from "./pitch";

const SR = 48000;

function sine(hz: number, sec: number, amp = 0.5): Float32Array {
  const n = Math.round(sec * SR);
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = amp * Math.sin((2 * Math.PI * hz * i) / SR);
  return x;
}

/** median detected pitch (Hz) over the middle of the signal */
function medianPitch(x: Float32Array): number {
  const det = new PitchDetectorCore({ sampleRate: SR, windowSize: 2048, medianSize: 1 });
  const hz: number[] = [];
  for (let o = Math.round(x.length * 0.1); o + 2048 < x.length * 0.9; o += 512) {
    const r = det.process(x.subarray(o, o + 2048));
    if (r.rawHz > 0) hz.push(r.rawHz);
  }
  hz.sort((a, b) => a - b);
  return hz[hz.length >> 1];
}

const cents = (a: number, b: number) => 1200 * Math.log2(a / b);

describe("wsolaStretch", () => {
  it("slows a 440 Hz sine to 0.75x keeping the pitch (< 5 cents) and scaling duration by 1/0.75 (< 1%)", () => {
    const x = sine(440, 3);
    const [y] = wsolaStretch([x], SR, 0.75);
    expect(Math.abs(y.length / (x.length / 0.75) - 1)).toBeLessThan(0.01);
    const f = medianPitch(y);
    expect(Math.abs(cents(f, 440))).toBeLessThan(5);
  });

  it("works at 0.5x on a chord-ish stereo signal (pitch kept, length doubled)", () => {
    const a = sine(220, 2, 0.3);
    const b = sine(330, 2, 0.2);
    const l = a.map((v, i) => v + b[i]);
    const r = a.slice();
    const [yl, yr] = wsolaStretch([l, r], SR, 0.5);
    expect(yl.length).toBe(yr.length);
    expect(Math.abs(yl.length / (l.length * 2) - 1)).toBeLessThan(0.01);
    expect(Math.abs(cents(medianPitch(yr), 220))).toBeLessThan(5);
  });

  it("keeps the time map linear: an impulse at input t lands near output t / rate", () => {
    const x = new Float32Array(SR * 4);
    // noise bed so the search has something to lock onto, plus clicks every second
    let s = 1;
    for (let i = 0; i < x.length; i++) {
      s = (s * 16807) % 2147483647;
      x[i] = ((s / 2147483647) - 0.5) * 0.02;
    }
    for (let t = 1; t < 4; t++) for (let i = 0; i < 48; i++) x[t * SR + i] = 0.9;
    const rate = 0.75;
    const [y] = wsolaStretch([x], SR, rate);
    for (let t = 1; t < 4; t++) {
      const exp = Math.round((t * SR) / rate);
      let best = 0, bi = 0;
      for (let i = exp - 0.03 * SR; i < exp + 0.03 * SR; i++) if (y[i] > best) (best = y[i]), (bi = i);
      expect(best).toBeGreaterThan(0.3);
      expect(Math.abs(bi - exp) / SR).toBeLessThan(0.015); // within 15 ms
    }
  });

  it("is fast enough for a 4-minute stereo song (< 10 s)", () => {
    const n = SR * 240;
    const l = new Float32Array(n);
    const r = new Float32Array(n);
    let s = 7;
    for (let i = 0; i < n; i++) {
      s = (s * 16807) % 2147483647;
      const noise = (s / 2147483647 - 0.5) * 0.1;
      const v = 0.3 * Math.sin((2 * Math.PI * 196 * i) / SR) + 0.2 * Math.sin((2 * Math.PI * 293.7 * i) / SR) + noise;
      l[i] = v;
      r[i] = v * 0.8;
    }
    for (const rate of [0.75, 0.5]) {
      const t0 = performance.now();
      const [y] = wsolaStretch([l, r], SR, rate);
      const ms = performance.now() - t0;
      console.log(`[stretch] 4-min stereo @ ${rate}x: ${(ms / 1000).toFixed(2)} s`);
      expect(y.length).toBe(Math.round(n / rate));
      expect(ms).toBeLessThan(10000);
    }
  }, 60000);
});
