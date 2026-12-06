import { describe, expect, it } from "vitest";
import { AutoGain, LevelMeter, blockLevels, meterPos } from "./autoGain";
import { PitchDetectorCore, rmsDb } from "./pitch";

const SR = 48000;
const HOP = 512;
const WIN = 2048;

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** voice-like tone (fundamental + harmonics) at `db` dBFS RMS over noise at `noiseDb`; `on(t)` gates the voice */
function signal(sec: number, hz: number, db: number, noiseDb: number, on: (t: number) => boolean = () => true): Float32Array {
  const n = Math.round(sec * SR);
  const out = new Float32Array(n);
  const r = rng(7);
  const parts = [1, 0.5, 0.33, 0.2];
  const norm = Math.sqrt(parts.reduce((a, p) => a + (p * p) / 2, 0));
  const amp = Math.pow(10, db / 20) / norm;
  const nAmp = Math.pow(10, noiseDb / 20) * Math.sqrt(3); // uniform noise rms = a/sqrt(3)
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    let v = 0;
    if (on(t)) parts.forEach((p, k) => (v += p * Math.sin(2 * Math.PI * hz * (k + 1) * t)));
    out[i] = v * amp + (r() * 2 - 1) * nAmp;
  }
  return out;
}

/** run the engine's per-hop loop: auto-gain measured on the hop, applied to the detector window */
function detect(sig: Float32Array, useGain: boolean) {
  const ag = new AutoGain();
  ag.enabled = useGain;
  const det = new PitchDetectorCore({ sampleRate: SR, windowSize: WIN });
  const win = new Float32Array(WIN);
  const out: { t: number; hz: number; gain: number }[] = [];
  for (let o = 0; o + HOP <= sig.length; o += HOP) {
    const hop = sig.subarray(o, o + HOP);
    ag.update(rmsDb(hop), HOP / SR);
    const g = ag.linear;
    win.copyWithin(0, HOP);
    for (let i = 0; i < HOP; i++) win[WIN - HOP + i] = hop[i] * g;
    const r = det.process(win);
    out.push({ t: (o + HOP) / SR, hz: r.hz, gain: ag.gainDb });
  }
  return out;
}

const voicedRate = (fr: { t: number; hz: number }[], from: number, hz: number) => {
  const tail = fr.filter((f) => f.t >= from);
  return tail.filter((f) => f.hz > 0 && Math.abs(1200 * Math.log2(f.hz / hz)) < 50).length / tail.length;
};

describe("AutoGain", () => {
  it("detects a -40 dBFS voice after auto-gain", () => {
    // 1 s of room noise (countdown), then phrases with breaths
    const sig = signal(7, 220, -40, -80, (t) => t > 1 && (t - 1) % 2.5 < 2.1);
    const fr = detect(sig, true);
    const sung = fr.filter((f) => f.t > 3.6 && f.t < 5.1);
    expect(voicedRate(sung, 0, 220)).toBeGreaterThan(0.95);
    expect(fr[fr.length - 1].gain).toBeGreaterThan(15);
    expect(fr[fr.length - 1].gain).toBeLessThanOrEqual(24);
  });

  it("rescues a -50 dBFS voice the gate would drop", () => {
    const sig = signal(7, 196, -50, -85, (t) => t > 1 && (t - 1) % 2.5 < 2.1);
    const sung = (fr: { t: number; hz: number }[]) => fr.filter((f) => f.t > 3.6 && f.t < 5.1);
    expect(voicedRate(sung(detect(sig, false)), 0, 196)).toBeLessThan(0.05);
    expect(voicedRate(sung(detect(sig, true)), 0, 196)).toBeGreaterThan(0.95);
  });

  it("gain is capped at +24 dB", () => {
    const ag = new AutoGain();
    for (let i = 0; i < 2000; i++) ag.update(i % 4 === 0 ? -110 : -70, HOP / SR);
    expect(ag.gainDb).toBeLessThanOrEqual(24);
  });

  it("leaves a healthy mic alone", () => {
    const fr = detect(signal(4, 330, -18, -70), true);
    expect(fr[fr.length - 1].gain).toBeLessThan(1);
  });

  it("does not amplify hiss into the detector (noise only)", () => {
    const sig = signal(6, 220, -200, -62); // noise floor only, fairly high
    const ag = new AutoGain();
    for (let o = 0; o + HOP <= sig.length; o += HOP) ag.update(rmsDb(sig.subarray(o, o + HOP)), HOP / SR);
    // boosted floor stays >= 6 dB under the -45 dB gate
    expect(-62 + ag.gainDb).toBeLessThanOrEqual(-50.5);
  });

  it("holds the gain through pauses between phrases", () => {
    const sig = signal(10, 247, -42, -80, (t) => t % 2 < 1.2);
    const fr = detect(sig, true);
    const late = fr.filter((f) => f.t > 5);
    const gains = late.map((f) => f.gain);
    expect(Math.max(...gains) - Math.min(...gains)).toBeLessThan(4);
  });
});

describe("LevelMeter", () => {
  it("flags clipping and holds it", () => {
    const m = new LevelMeter();
    const hot = new Float32Array(512).map((_, i) => (i % 50 < 5 ? 1 : 0.3));
    m.push(blockLevels(hot), 1000, 0.01);
    expect(m.clipping(1500)).toBe(true);
    expect(m.clipping(3500)).toBe(false);
    expect(m.peakDb).toBeCloseTo(0, 3);
  });

  it("a single full-scale click is not clipping", () => {
    const m = new LevelMeter();
    const b = new Float32Array(512);
    b[10] = 1;
    m.push(blockLevels(b), 0, 0.01);
    expect(m.clipping(10)).toBe(false);
  });

  it("meter position", () => {
    expect(meterPos(-Infinity)).toBe(0);
    expect(meterPos(-30)).toBeCloseTo(0.5);
    expect(meterPos(3)).toBe(1);
  });
});
