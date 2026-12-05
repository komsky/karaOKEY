import { describe, it, expect } from "vitest";
import { PitchDetectorCore, hzToMidi, midiToHz, rmsDb } from "./pitch";
import { fakeFrames, createFakeMic } from "./fakeMic";
import { detectOnsets } from "./engine";
import type { Song } from "../chart/types";

const SR = 48000;
const W = 2048;
const HOP = 512;

/** vocal-like: fundamental + decaying harmonics, slight vibrato */
function synth(hz: number | ((t: number) => number), seconds: number, amp = 0.3, harmonics = [1, 0.5, 0.3, 0.2, 0.1], noise = 0) {
  const n = Math.round(seconds * SR);
  const out = new Float32Array(n);
  let phase = 0;
  let seed = 12345;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff) * 2 - 1;
  for (let i = 0; i < n; i++) {
    const f = typeof hz === "number" ? hz : hz(i / SR);
    phase += (2 * Math.PI * f) / SR;
    let s = 0;
    harmonics.forEach((a, k) => (s += a * Math.sin((k + 1) * phase)));
    out[i] = (amp * s) / harmonics.reduce((a, b) => a + b, 0) + noise * rnd();
  }
  return out;
}

function run(core: PitchDetectorCore, sig: Float32Array) {
  const res = [];
  for (let o = 0; o + W <= sig.length; o += HOP) res.push(core.process(sig.subarray(o, o + W)));
  return res;
}

const cents = (a: number, b: number) => 1200 * Math.log2(a / b);

describe("hz/midi", () => {
  it("converts", () => {
    expect(hzToMidi(440)).toBeCloseTo(69, 9);
    expect(midiToHz(60)).toBeCloseTo(261.6256, 3);
    expect(hzToMidi(0)).toBeNaN();
    expect(midiToHz(NaN)).toBe(0);
    expect(rmsDb(new Float32Array(10).fill(0.5))).toBeCloseTo(-6.02, 1);
  });
});

describe("PitchDetectorCore", () => {
  for (const hz of [80, 98, 130.8, 196, 261.6, 330, 440, 523.3, 700, 880, 1000]) {
    it(`sine ${hz} Hz within 10 cents`, () => {
      const res = run(new PitchDetectorCore(), synth(hz, 0.3, 0.3, [1]));
      const last = res[res.length - 1];
      expect(last.hz).toBeGreaterThan(0);
      expect(Math.abs(cents(last.hz, hz))).toBeLessThan(10);
    });
    it(`vocal-like ${hz} Hz within 10 cents`, () => {
      const res = run(new PitchDetectorCore(), synth(hz, 0.3, 0.3, [1, 0.6, 0.4, 0.25, 0.15], 0.005));
      const voiced = res.slice(4).filter((r) => r.hz > 0);
      expect(voiced.length).toBeGreaterThan(res.length * 0.6);
      for (const r of voiced) expect(Math.abs(cents(r.hz, hz))).toBeLessThan(10);
    });
  }

  it("gates silence and quiet signals", () => {
    const core = new PitchDetectorCore();
    expect(core.process(new Float32Array(W)).hz).toBe(0);
    // -60 dBFS sine is below the -45 gate
    const quiet = run(new PitchDetectorCore(), synth(220, 0.2, 0.0014, [1]));
    expect(quiet.every((r) => r.hz === 0 && Number.isNaN(r.midi))).toBe(true);
    // configurable gate
    const loose = run(new PitchDetectorCore({ rmsGateDb: -70 }), synth(220, 0.2, 0.0014, [1]));
    expect(loose.some((r) => r.hz > 0)).toBe(true);
  });

  it("rejects noise via clarity gate", () => {
    let seed = 1;
    const noise = new Float32Array(SR / 4).map(() => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5) * 0.5);
    const res = run(new PitchDetectorCore(), noise);
    const voicedFrac = res.filter((r) => r.hz > 0).length / res.length;
    expect(voicedFrac).toBeLessThan(0.1);
  });

  it("median filter removes a single-frame glitch", () => {
    const core = new PitchDetectorCore({ medianSize: 5 });
    const a = synth(220, 0.2, 0.3, [1]);
    const b = synth(330, 0.2, 0.3, [1]);
    const outs: number[] = [];
    for (let i = 0; i < 8; i++) outs.push(core.process(a.subarray(i * HOP, i * HOP + W)).midi);
    const glitch = core.process(b.subarray(0, W)).midi; // one frame at a fifth above
    expect(Math.abs(glitch - hzToMidi(220))).toBeLessThan(0.1);
    expect(outs.at(-1)!).toBeCloseTo(hzToMidi(220), 1);
  });

  it("suppresses short octave jumps but accepts sustained ones", () => {
    const core = new PitchDetectorCore({ medianSize: 1, octaveHoldFrames: 3 });
    const lo = synth(200, 0.1, 0.3, [1]).subarray(0, W);
    const hi = synth(400, 0.1, 0.3, [1]).subarray(0, W);
    for (let i = 0; i < 4; i++) core.process(lo);
    const m200 = hzToMidi(200);
    expect(core.process(hi).midi).toBeCloseTo(m200, 1); // folded
    expect(core.process(hi).midi).toBeCloseTo(m200, 1);
    expect(core.process(hi).midi).toBeCloseTo(m200 + 12, 1); // persisted -> accepted
    expect(core.process(hi).midi).toBeCloseTo(m200 + 12, 1);
  });

  it("tracks a gliding melody", () => {
    const f = (t: number) => 220 * Math.pow(2, t); // one octave per second
    const sig = synth(f, 1, 0.3, [1, 0.5, 0.3]);
    const core = new PitchDetectorCore({ medianSize: 3 });
    let i = 0;
    for (let o = 0; o + W <= sig.length; o += HOP, i++) {
      const r = core.process(sig.subarray(o, o + W));
      if (i < 3) continue;
      const tc = (o + W / 2) / SR;
      expect(Math.abs(r.midi - hzToMidi(f(tc)))).toBeLessThan(0.35); // median lag on a fast glide
    }
  });
});

describe("fake mic", () => {
  const song: Song = {
    header: { title: "t", artist: "a", bpm: 120, gap: 0 },
    tracks: [
      {
        name: "P1",
        lines: [
          {
            start: 1,
            end: 3,
            notes: [
              { start: 1, duration: 0.5, pitch: 60, text: "la", kind: "normal" },
              { start: 2, duration: 1, pitch: 64, text: "la", kind: "golden" },
            ],
          },
        ],
      },
    ],
  };
  it("follows the chart with noise", () => {
    const frames = fakeFrames({ song, missRate: 0, noiseCents: 20, seed: 3 }, 0, 3.5);
    expect(frames.length).toBeGreaterThan(290);
    const inNote = frames.filter((f) => f.t > 2.1 && f.t < 2.9);
    expect(inNote.every((f) => Math.abs(f.midi - 64) < 1)).toBe(true);
    expect(frames.filter((f) => f.t < 0.9).every((f) => f.hz === 0)).toBe(true);
    expect(frames.filter((f) => f.t > 1.6 && f.t < 1.95).every((f) => f.hz === 0)).toBe(true);
  });
  it("pumps frames up to the song clock", () => {
    let now = 0;
    const mic = createFakeMic({ song, songClock: () => now, autoStart: false, transpose: -12, missRate: 0 });
    const got: number[] = [];
    mic.onFrame((f) => got.push(f.midi));
    now = 1.3;
    mic.pump();
    now = 2.5;
    mic.pump();
    const voiced = got.filter((m) => !Number.isNaN(m));
    expect(got.length).toBeGreaterThan(100);
    expect(voiced.some((m) => Math.abs(m - 52) < 1)).toBe(true);
    mic.stop();
  });
});

describe("detectOnsets", () => {
  it("finds the beep delay", () => {
    const sig = new Float32Array(SR * 4);
    let s = 7;
    for (let i = 0; i < sig.length; i++) sig[i] = ((s = (s * 16807) % 2147483647) / 2147483647 - 0.5) * 0.002;
    const t0 = 10; // ctx time of sig[0]
    const times = [10.5, 11.2, 11.9, 12.6, 13.3];
    for (const T of times) {
      const a = Math.round((T + 0.123 - t0) * SR);
      for (let i = 0; i < 0.06 * SR; i++) sig[a + i] += 0.2 * Math.sin((2 * Math.PI * 1000 * i) / SR);
    }
    const ms = detectOnsets(sig, SR, t0, times, 0.6)!;
    expect(ms).toBeGreaterThanOrEqual(122);
    expect(ms).toBeLessThanOrEqual(125);
    expect(detectOnsets(new Float32Array(SR * 4), SR, t0, times, 0.6)).toBeNull();
  });
});
