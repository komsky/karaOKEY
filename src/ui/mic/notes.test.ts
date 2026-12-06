import { describe, expect, it } from "vitest";
import { noteInfo, noteName, dbToLevel, detectClapDelay } from "./notes";
import { hzToMidi } from "../../audio";

describe("note names", () => {
  it("names A4 at 440 Hz", () => {
    expect(noteName(hzToMidi(440))).toBe("A4");
    expect(noteInfo(hzToMidi(440))!.cents).toBe(0);
  });
  it("names middle C and sharps", () => {
    expect(noteName(60)).toBe("C4");
    expect(noteName(61)).toBe("C#4");
    expect(noteName(hzToMidi(261.63))).toBe("C4");
  });
  it("rounds to the nearest note with signed cents", () => {
    const n = noteInfo(69.3)!;
    expect(n.name).toBe("A4");
    expect(n.cents).toBe(30);
    expect(noteInfo(68.6)!.cents).toBe(-40);
    expect(noteInfo(NaN)).toBeNull();
  });
  it("maps dB to meter level", () => {
    expect(dbToLevel(-Infinity)).toBe(0);
    expect(dbToLevel(-60)).toBe(0);
    expect(dbToLevel(-30)).toBeCloseTo(0.5);
    expect(dbToLevel(3)).toBe(1);
  });
});

describe("clap test", () => {
  it("finds the median delay of loud onsets after clicks", () => {
    const hop = 512 / 48000;
    const clicks = [2, 2.75, 3.5, 4.25, 5, 5.75];
    const delay = 0.18;
    const frames: { c: number; db: number }[] = [];
    for (let c = 0; c < 7; c += hop) {
      const loud = clicks.some((t) => c >= t + delay - 0.016 && c < t + delay + 0.08);
      frames.push({ c, db: loud ? -12 : -62 });
    }
    const ms = detectClapDelay({ frames, clicks, quietUntil: 1.5 });
    expect(ms).not.toBeNull();
    expect(Math.abs(ms! - 180)).toBeLessThan(15);
  });
  it("returns null when nothing is heard", () => {
    const frames = Array.from({ length: 500 }, (_, i) => ({ c: i * 0.01, db: -70 }));
    expect(detectClapDelay({ frames, clicks: [1, 2, 3, 4], quietUntil: 0.5 })).toBeNull();
  });
});
