import { describe, expect, it } from "vitest";
import { SmartGuide } from "./smartGuide";

const DT = 1 / 60;
function run(g: SmartGuide, sec: number, inNote: boolean, onPitch: boolean, base = 0.2) {
  let v = 0;
  for (let t = 0; t < sec; t += DT) v = g.update(DT, { inNote, onPitch }, base);
  return v;
}

describe("SmartGuide", () => {
  it("stays at the base level while the singer is on pitch", () => {
    const g = new SmartGuide();
    expect(run(g, 10, true, true)).toBeCloseTo(0.2);
    expect(g.helping).toBe(false);
  });

  it("comes up after 2 s lost inside notes, not before", () => {
    const g = new SmartGuide();
    run(g, 1.8, true, false);
    expect(g.helping).toBe(false);
    run(g, 0.3, true, false);
    expect(g.helping).toBe(true);
    expect(run(g, 1.5, true, false)).toBeCloseTo(0.8);
  });

  it("goes back down once the singer is on pitch again", () => {
    const g = new SmartGuide();
    run(g, 4, true, false);
    run(g, 0.5, true, true);
    expect(g.helping).toBe(true); // a lucky blip is not enough
    run(g, 0.5, true, true);
    expect(g.helping).toBe(false);
    expect(run(g, 2, true, true)).toBeCloseTo(0.2);
  });

  it("silence between lines does not count as lost", () => {
    const g = new SmartGuide();
    run(g, 1.5, true, false);
    run(g, 8, false, false); // instrumental
    run(g, 1.0, true, false);
    expect(g.helping).toBe(false);
  });

  it("never lowers a guide the player turned up", () => {
    const g = new SmartGuide();
    expect(run(g, 5, true, false, 0.95)).toBeCloseTo(0.95);
  });
});
