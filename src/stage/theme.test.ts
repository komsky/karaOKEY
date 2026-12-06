import { describe, expect, it } from "vitest";
import { BeatTracker, deriveTheme, kmeans, styleFromTags, rgbToHsl, hexToRgb } from "./theme";

describe("styleFromTags", () => {
  it.each([
    ["surf-pop, doo-wop, male vocals", "sunset"],
    ["EDM, big room, festival", "neon"],
    ["synth-pop, 80s", "neon"],
    ["hard rock, electric guitar", "rock"],
    ["pop rock", "rock"],
    ["ambient, piano, ethereal", "aurora"],
    ["rockabilly", "sunset"],
    ["acoustic folk ballad", "classic"],
    ["", "classic"],
    [undefined, "classic"],
  ])("%s -> %s", (tags, want) => {
    expect(styleFromTags(tags as string)).toBe(want);
  });
});

describe("kmeans", () => {
  it("finds the dominant colours of a two-colour image", () => {
    const px: number[] = [];
    for (let i = 0; i < 300; i++) px.push(250, 120, 30, 255); // orange 75%
    for (let i = 0; i < 100; i++) px.push(20, 30, 120, 255); // navy 25%
    const sw = kmeans(px, 3);
    expect(sw[0].weight).toBeGreaterThan(0.7);
    expect(Math.abs(sw[0].r - 250)).toBeLessThan(2);
    const navy = sw.find((s) => s.b > 100 && s.r < 40)!;
    expect(navy.weight).toBeCloseTo(0.25, 2);
  });
});

describe("deriveTheme", () => {
  it("classic setting ignores tags and cover", () => {
    const t = deriveTheme("EDM", [{ r: 0, g: 255, b: 0, weight: 1 }], true);
    expect(t.style).toBe("classic");
    expect(t.accents[0]).toBe("#FF3D8B");
  });
  it("tints a classic/default theme with the cover's most colourful swatch", () => {
    const t = deriveTheme("folk", [
      { r: 30, g: 30, b: 30, weight: 0.6 },
      { r: 40, g: 200, b: 90, weight: 0.4 },
    ]);
    expect(t.style).toBe("classic");
    const [h] = rgbToHsl(hexToRgb(t.accents[0]));
    expect(h).toBeGreaterThan(120);
    expect(h).toBeLessThan(160);
  });
  it("marks the sunset theme bright (lyrics outline)", () => {
    expect(deriveTheme("surf-pop, doo-wop").bright).toBe(true);
    expect(deriveTheme("techno").bright).toBe(false);
  });
});

describe("BeatTracker", () => {
  it("pulses on kicks at 120 bpm and stays quiet on a steady tone", () => {
    const bt = new BeatTracker();
    let pulses = 0, prev = 0;
    for (let f = 0; f < 60 * 8; f++) {
      const t = f / 60;
      const kick = (t % 0.5) < 0.08 ? 0.8 : 0.25; // 120 bpm kick over a pad
      bt.push(kick, 1 / 60, t * 1000);
      if (bt.pulse > 0.4 && prev <= 0.4) pulses++;
      prev = bt.pulse;
    }
    expect(pulses).toBeGreaterThanOrEqual(14); // ~16 kicks in 8 s
    expect(pulses).toBeLessThanOrEqual(17);
    const steady = new BeatTracker();
    let sp = 0;
    for (let f = 0; f < 600; f++) {
      steady.push(0.7, 1 / 60, (f / 60) * 1000);
      if (f > 120 && steady.pulse > 0.4) sp++;
    }
    expect(sp).toBe(0);
    expect(steady.level).toBeGreaterThan(0.9);
  });
});
