import { describe, expect, it } from "vitest";
import { AutoDelayTracker, estimateMicDelay, rampValue, type DelayFrame, type DelayNote } from "./autoDelay";
import { fakeFrames } from "./fakeMic";
import type { Song } from "../chart/types";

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

/** a pop-like chart: lines of 6-9 syllables (0.2-0.6 s), short gaps between notes, 1-3 s between lines */
function chart(seed = 3, until = 70): DelayNote[] {
  const r = rng(seed);
  const notes: DelayNote[] = [];
  let t = 4;
  let pitch = 62;
  while (t < until) {
    const n = 6 + Math.floor(r() * 4);
    for (let i = 0; i < n; i++) {
      const d = 0.2 + r() * 0.4;
      pitch = Math.max(55, Math.min(72, pitch + Math.round((r() - 0.5) * 6)));
      notes.push({ start: t, duration: d, pitch, kind: i === 3 && r() < 0.2 ? "golden" : "normal" });
      t += d + 0.04 + r() * 0.1;
    }
    t += 1 + r() * 2;
  }
  return notes;
}

function songOf(notes: DelayNote[]): Song {
  return {
    header: { title: "t", artist: "a", bpm: 120, gap: 0 },
    tracks: [{ lines: [{ start: notes[0].start, end: notes[notes.length - 1].start + 1, notes: notes.map((n) => ({ ...n, text: "la", kind: (n.kind ?? "normal") as "normal" })) }] }],
  } as unknown as Song;
}

interface SimOpts {
  lagMs: number;
  seed?: number;
  skill?: number;
  /** fraction of voiced frames turned into octave errors */
  octave?: number;
  /** probability per frame of a spurious voiced frame (breath, bleed) at a random pitch */
  spurious?: number;
  /** singer timing jitter per note is in fakeSinger (onset lag); extra constant early/late singing, s */
  until?: number;
}

/** frames a singer following `notes` produces, captured `lagMs` late */
function simulate(notes: DelayNote[], o: SimOpts): DelayFrame[] {
  const r = rng((o.seed ?? 1) * 97);
  const fr = fakeFrames({ song: songOf(notes), trackIndex: 0, skill: o.skill ?? 0.85, seed: o.seed ?? 1, onsetLagSec: 0.02, releaseEarlySec: 0.03 }, 0, o.until ?? 36);
  return fr.map((f) => {
    let midi = f.midi;
    if (Number.isFinite(midi) && r() < (o.octave ?? 0)) midi += r() < 0.5 ? 12 : -12;
    if (!Number.isFinite(midi) && r() < (o.spurious ?? 0)) midi = 50 + r() * 25;
    return { raw: f.t + o.lagMs / 1000, midi };
  });
}

describe("estimateMicDelay", () => {
  const notes = chart();

  for (const lag of [-60, 0, 120, 200, 350, 480]) {
    it(`finds a ${lag} ms lag`, () => {
      const e = estimateMicDelay(simulate(notes, { lagMs: lag, seed: 5 }), notes);
      expect(e.ok).toBe(true);
      expect(Math.abs(e.delayMs - lag + 5)).toBeLessThan(25); // -5: the simulated singer starts 20 ms late and stops 30 ms early
      expect(e.confidence).toBeGreaterThan(0.5);
    });
  }

  it("is robust to noise, misses, octave errors and spurious frames", () => {
    for (const seed of [1, 2, 3, 4]) {
      const e = estimateMicDelay(simulate(notes, { lagMs: 200, seed, skill: 0.6, octave: 0.15, spurious: 0.08 }), notes);
      expect(e.ok, `seed ${seed}`).toBe(true);
      expect(Math.abs(e.delayMs - 195)).toBeLessThan(30);
    }
  });

  it("rejects silence", () => {
    const frames: DelayFrame[] = [];
    for (let t = 0; t < 36; t += 512 / 48000) frames.push({ raw: t, midi: NaN });
    const e = estimateMicDelay(frames, notes);
    expect(e.ok).toBe(false);
    expect(e.reason).toBe("silence");
  });

  it("rejects random singing (wrong notes at random times)", () => {
    for (const seed of [1, 2, 3, 4, 5, 6]) {
      const r = rng(seed);
      const frames: DelayFrame[] = [];
      let voiced = false;
      let pitch = 60;
      for (let t = 0; t < 36; t += 512 / 48000) {
        if (r() < 0.02) {
          voiced = !voiced;
          pitch = 50 + r() * 25;
        }
        frames.push({ raw: t, midi: voiced ? pitch + (r() - 0.5) * 0.4 : NaN });
      }
      const e = estimateMicDelay(frames, notes);
      expect(e.ok, `seed ${seed}: ${e.reason} conf ${e.confidence.toFixed(2)} match ${e.match.toFixed(2)}`).toBe(false);
    }
  });

  it("rejects humming one constant pitch through the song", () => {
    const frames: DelayFrame[] = [];
    for (let t = 0; t < 36; t += 512 / 48000) frames.push({ raw: t, midi: 64 });
    expect(estimateMicDelay(frames, notes).ok).toBe(false);
  });

  it("rejects a singer that only sang a couple of words", () => {
    const all = simulate(notes, { lagMs: 200, seed: 9 });
    const few = all.map((f) => (f.raw > 4 && f.raw < 6.2 ? f : { ...f, midi: NaN }));
    expect(estimateMicDelay(few, notes).ok).toBe(false);
  });
});

describe("AutoDelayTracker", () => {
  const notes = chart(11);
  const hop = 512 / 48000;

  function run(lagMs: number, appliedMs: number, frames: (t: number) => number) {
    const tr = new AutoDelayTracker(notes);
    let decision = null as ReturnType<AutoDelayTracker["poll"]>;
    for (let t = 0; t < 90 && !tr.done; t += hop) {
      const raw = t + lagMs / 1000;
      tr.push({ t: raw - appliedMs / 1000, midi: frames(t) }, appliedMs);
      const d = tr.poll(t, appliedMs);
      if (d) decision = d;
    }
    return { tr, decision };
  }

  it("adjusts a wrong saved latency after ~30 s of good singing", () => {
    const sim = simulate(notes, { lagMs: 0, seed: 4, until: 90 });
    const byT = (t: number) => sim[Math.min(sim.length - 1, Math.round(t / hop))]?.midi ?? NaN;
    const { decision } = run(200, 0, byT);
    expect(decision?.action).toBe("apply");
    if (decision?.action === "apply") expect(Math.abs(decision.delayMs - 195)).toBeLessThanOrEqual(30);
  });

  it("keeps a latency that is already right", () => {
    const sim = simulate(notes, { lagMs: 0, seed: 4, until: 90 });
    const byT = (t: number) => sim[Math.min(sim.length - 1, Math.round(t / hop))]?.midi ?? NaN;
    const { decision } = run(200, 210, byT);
    expect(decision?.action).toBe("keep");
  });

  it("never moves on silence (gives up)", () => {
    const { decision, tr } = run(200, 150, () => NaN);
    expect(tr.done).toBe(true);
    expect(decision?.action).toBe("giveup");
  });

  it("ramp", () => {
    expect(rampValue(150, 200, 0, 2)).toBe(150);
    expect(rampValue(150, 200, 1, 2)).toBe(175);
    expect(rampValue(150, 200, 3, 2)).toBe(200);
  });
});
