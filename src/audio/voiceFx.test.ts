import { describe, expect, it } from "vitest";
import { echoDelaySec, ECHO_FIXED_SEC, makeImpulse, rt60, REVERB_SPECS } from "./voiceFx";
import { DEFAULT_AUDIO_PREFS, getAudioPrefs, setAudioPrefs, onAudioPrefs, smartGuideOn, fxActive } from "./prefs";

describe("echoDelaySec", () => {
  it("syncs one beat to the song tempo folded into 100..200 BPM", () => {
    expect(echoDelaySec(120)).toBeCloseTo(0.5);
    expect(echoDelaySec(480)).toBeCloseTo(0.5); // UltraStar quarter-beat BPM
    expect(echoDelaySec(60)).toBeCloseTo(0.5);
    expect(echoDelaySec(150)).toBeCloseTo(0.4);
    for (const b of [37, 91, 199.9, 200, 333, 1000]) {
      const d = echoDelaySec(b);
      expect(d).toBeGreaterThan(0.299);
      expect(d).toBeLessThanOrEqual(0.6);
    }
  });
  it("falls back to a fixed time", () => {
    expect(echoDelaySec(undefined)).toBe(ECHO_FIXED_SEC);
    expect(echoDelaySec(0)).toBe(ECHO_FIXED_SEC);
    expect(echoDelaySec(120, false)).toBe(ECHO_FIXED_SEC);
  });
});

describe("makeImpulse", () => {
  const sr = 24000;
  for (const p of ["room", "hall", "stadium"] as const) {
    it(`${p}: decay time matches the preset`, () => {
      const [l, r] = makeImpulse(sr, p);
      const spec = REVERB_SPECS[p];
      expect(l.length).toBe(Math.round(spec.length * sr));
      const t = (rt60(l, sr) + rt60(r, sr)) / 2;
      expect(t).toBeGreaterThan(spec.rt60 * 0.7);
      expect(t).toBeLessThan(spec.rt60 * 1.3);
      // pre-delay is silent
      const pre = Math.round(spec.preDelay * sr);
      for (let i = 0; i < pre; i++) expect(l[i]).toBe(0);
      // unit energy per channel (on average)
      let e = 0;
      for (const d of [l, r]) for (let i = 0; i < d.length; i++) e += d[i] * d[i];
      expect(e / 2).toBeCloseTo(1, 3);
    });
  }
  it("stereo channels are decorrelated and deterministic", () => {
    const [l, r] = makeImpulse(sr, "hall");
    let c = 0, el = 0, er = 0;
    for (let i = 0; i < l.length; i++) (c += l[i] * r[i]), (el += l[i] * l[i]), (er += r[i] * r[i]);
    expect(Math.abs(c / Math.sqrt(el * er))).toBeLessThan(0.2);
    expect(makeImpulse(sr, "hall")[0]).toEqual(l);
  });
  it("bigger spaces decay longer", () => {
    const d = (p: "room" | "hall" | "stadium") => rt60(makeImpulse(sr, p)[0], sr);
    expect(d("room")).toBeLessThan(d("hall"));
    expect(d("hall")).toBeLessThan(d("stadium"));
  });
});

describe("audio prefs", () => {
  it("defaults, persistence, sanitising and listeners", () => {
    expect(getAudioPrefs()).toEqual(DEFAULT_AUDIO_PREFS);
    let seen = 0;
    const off = onAudioPrefs(() => seen++);
    setAudioPrefs({ reverb: "hall", monitor: 3, smartGuide: "bogus" as never });
    off();
    expect(seen).toBe(1);
    const p = getAudioPrefs();
    expect(p.reverb).toBe("hall");
    expect(p.monitor).toBe(1);
    expect(p.smartGuide).toBe("auto");
    expect(fxActive(p)).toBe(true);
    setAudioPrefs(DEFAULT_AUDIO_PREFS);
    expect(fxActive(getAudioPrefs())).toBe(false);
  });
  it("smart guide default follows Easy", () => {
    expect(smartGuideOn("auto", "easy")).toBe(true);
    expect(smartGuideOn("auto", "hard")).toBe(false);
    expect(smartGuideOn("on", "hard")).toBe(true);
    expect(smartGuideOn("off", "easy")).toBe(false);
  });
});
