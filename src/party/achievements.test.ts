import { describe, expect, it } from "vitest";
import { langCode, newUnlocks, perfStats, unlockedTonight, unlocksPerSong, type AchItem, type AchPerf } from "./achievements";

const EVENING = new Date(2026, 11, 5, 21, 0).getTime();
const LATE = new Date(2026, 11, 6, 0, 30).getTime();
const perf = (playerId: string, total: number, extra: Partial<AchPerf> = {}): AchPerf => ({ playerId, name: playerId.toUpperCase(), color: "#fff", total, ...extra });
const song = (perfs: AchPerf[], extra: Partial<AchItem> = {}): AchItem => ({ at: EVENING, perfs, ...extra });
const ids = (u: { id: string }[]) => u.map((x) => x.id);

describe("achievements", () => {
  it("first song, once", () => {
    const h = [song([perf("a", 3000)]), song([perf("a", 4000)])];
    expect(ids(unlocksPerSong(h)[0])).toEqual(["first"]);
    expect(unlocksPerSong(h)[1]).toEqual([]);
  });

  it("golden throat needs every golden note (and at least one)", () => {
    expect(ids(newUnlocks([song([perf("a", 1, { golden: { hit: 4, total: 4 } })])]))).toContain("golden");
    expect(ids(newUnlocks([song([perf("a", 1, { golden: { hit: 3, total: 4 } })])]))).not.toContain("golden");
    expect(ids(newUnlocks([song([perf("a", 1, { golden: { hit: 0, total: 0 } })])]))).not.toContain("golden");
  });

  it("perfect line x5 and pitch perfect on Hard", () => {
    const u = newUnlocks([song([perf("a", 1, { perfectLines: 5, difficulty: "hard", notesPct: 0.96 })])]);
    expect(ids(u)).toEqual(expect.arrayContaining(["perfect5", "pitch"]));
    const easy = newUnlocks([song([perf("a", 1, { perfectLines: 4, difficulty: "easy", notesPct: 0.99 })])]);
    expect(ids(easy)).not.toContain("perfect5");
    expect(ids(easy)).not.toContain("pitch");
  });

  it("duet partners, night owl, polyglot, marathon", () => {
    expect(ids(newUnlocks([song([perf("a", 1), perf("b", 1)], { sing: "duet" })]))).toContain("duet");
    expect(ids(newUnlocks([song([perf("a", 1), perf("b", 1)], { sing: "duel" })]))).not.toContain("duet");
    expect(ids(newUnlocks([song([perf("a", 1)], { at: LATE })]))).toContain("owl");
    const poly = [song([perf("a", 1)], { lang: "English" }), song([perf("a", 1)], { lang: "Polish" })];
    expect(ids(newUnlocks(poly))).toEqual(["polyglot"]);
    const five = Array.from({ length: 5 }, () => song([perf("a", 1)]));
    expect(ids(newUnlocks(five))).toEqual(["marathon"]);
    expect(ids(newUnlocks(five.slice(0, 4)))).toEqual([]);
  });

  it("comeback: last on the board, later first", () => {
    const h = [song([perf("a", 5000)]), song([perf("b", 4000)]), song([perf("c", 1000)]), song([perf("c", 9000)])];
    const per = unlocksPerSong(h);
    expect(ids(per[3])).toEqual(["comeback"]);
    expect(per[3][0].playerId).toBe("c");
    // never last -> no comeback
    const h2 = [song([perf("a", 1000)]), song([perf("b", 4000)]), song([perf("c", 3000)]), song([perf("c", 9000)])];
    expect(ids(newUnlocks(h2))).toEqual([]);
  });

  it("tournament champion", () => {
    expect(ids(newUnlocks([song([perf("a", 1), perf("b", 2)], { champion: "b" })]))).toEqual(["first", "first", "champion"]);
    // 1-mic final: the champion sang the first leg, the runner-up sang last
    const per = unlocksPerSong([song([perf("a", 5000)]), song([perf("b", 4000)], { champion: "a" })]);
    expect(per[1].map((u) => `${u.playerId}:${u.id}`)).toEqual(["b:first", "a:champion"]);
  });

  it("collects the night per singer", () => {
    const m = unlockedTonight([song([perf("a", 1)], { at: LATE }), song([perf("b", 1)])]);
    expect(m.get("a")).toEqual(["first", "owl"]);
    expect(m.get("b")).toEqual(["first"]);
  });

  it("reads stage stats and languages", () => {
    expect(perfStats({ lines: [{ rating: "perfect" }, { rating: "good" }, { rating: "perfect" }], stage: { goldenHit: 2, goldenTotal: 3, notesHitPct: 0.8 } })).toEqual({
      perfectLines: 2,
      golden: { hit: 2, total: 3 },
      notesPct: 0.8,
    });
    expect(perfStats(undefined)).toEqual({});
    expect(langCode("Polski")).toBe("pl");
    expect(langCode("EN")).toBe("en");
    expect(langCode("")).toBeUndefined();
  });
});
