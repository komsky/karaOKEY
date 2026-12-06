import { describe, expect, it } from "vitest";
import { computeAwards, songHardness, type AwardItem, type AwardPerf } from "./awards";
import type { Song } from "../chart/types";

const p = (playerId: string, total: number, extra: Partial<AwardPerf> = {}): AwardPerf => ({ playerId, name: playerId.toUpperCase(), color: "#fff", total, ...extra });

describe("awards", () => {
  const night: AwardItem[] = [
    { title: "Easy", perfs: [p("a", 3000, { golden: { hit: 1, total: 4 } })], hardness: 20 },
    { title: "Hard", perfs: [p("b", 6000, { golden: { hit: 3, total: 4 } })], hardness: 70, reactions: 9 },
    { title: "Duo", sing: "duet", perfs: [p("a", 5000), p("c", 4000)], hardness: 40, reactions: 2 },
    { title: "Redemption", perfs: [p("a", 8000)], hardness: 30 },
  ];

  it("hands out every award in show order, MVP last", () => {
    const aw = computeAwards(night);
    expect(aw.map((a) => a.id)).toEqual(["brave", "improved", "golden", "duet", "crowd", "mvp"]);
    const by = Object.fromEntries(aw.map((a) => [a.id, a]));
    expect(by.brave).toMatchObject({ value: 70, song: "Hard" });
    expect(by.brave.winners.map((w) => w.playerId)).toEqual(["b"]);
    expect(by.improved).toMatchObject({ value: 5000, winners: [{ playerId: "a" }] });
    expect(by.golden).toMatchObject({ value: 75, winners: [{ playerId: "b" }] });
    expect(by.duet.winners.map((w) => w.playerId)).toEqual(["a", "c"]);
    expect(by.crowd).toMatchObject({ value: 9, winners: [{ playerId: "b" }] });
    expect(by.mvp).toMatchObject({ value: 16000, winners: [{ playerId: "a" }] });
  });

  it("skips awards nobody earned", () => {
    const aw = computeAwards([{ title: "Solo", perfs: [p("a", 4000)] }]);
    expect(aw.map((a) => a.id)).toEqual(["mvp"]);
    expect(computeAwards([])).toEqual([]);
  });

  it("rates fast, wide songs harder than slow, narrow ones", () => {
    const mk = (n: number, dur: number, spread: number): Song => ({
      header: { title: "x", artist: "y", bpm: 120, gap: 0 },
      tracks: [{ name: "P1", lines: [{ start: 0, end: n * dur, notes: Array.from({ length: n }, (_, i) => ({ start: i * dur, duration: dur * 0.9, pitch: 60 + (i % 2) * spread, text: "la", kind: "normal" as const })) }] }],
    });
    expect(songHardness(mk(40, 0.15, 12))).toBeGreaterThan(songHardness(mk(10, 0.8, 2)));
    expect(songHardness({ header: { title: "", artist: "", bpm: 1, gap: 0 }, tracks: [] })).toBe(0);
  });
});
