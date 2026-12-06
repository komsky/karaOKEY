import { describe, expect, it } from "vitest";
import { insertScore, bumpSinger, isPracticeResult, starsFor, type HighScore } from "./scores";
import type { ScoreState } from "../score/types";

const hs = (name: string, score: number, at = 1): HighScore => ({ name, score, difficulty: "easy", at });

describe("high scores", () => {
  it("keeps the top 5, ranks new scores, earlier ties win", () => {
    let list: HighScore[] = [];
    for (const [i, sc] of [5000, 7000, 6000, 4000, 9000].entries()) list = insertScore(list, hs(`s${i}`, sc, i)).list;
    expect(list.map((x) => x.score)).toEqual([9000, 7000, 6000, 5000, 4000]);
    const r = insertScore(list, hs("new", 6500, 10));
    expect(r.rank).toBe(3);
    expect(r.list).toHaveLength(5);
    expect(r.list.map((x) => x.score)).not.toContain(4000);
    expect(insertScore(r.list, hs("low", 100, 11)).rank).toBeNull();
    expect(insertScore(r.list, hs("tie", 9000, 12)).rank).toBe(2);
  });
  it("tracks singers: count, best titles (one per song)", () => {
    let s = bumpSinger(undefined, " Ana ", "a", "Song A", 5000, 1);
    s = bumpSinger(s, "Ana", "a", "Song A", 7000, 2);
    s = bumpSinger(s, "Ana", "b", "Song B", 6000, 3);
    s = bumpSinger(s, "Ana", "a", "Song A", 1000, 4);
    expect(s.name).toBe("Ana");
    expect(s.songs).toBe(4);
    expect(s.best).toEqual([
      { songId: "a", title: "Song A", score: 7000 },
      { songId: "b", title: "Song B", score: 6000 },
    ]);
  });
  it("spots practice results and maps stars", () => {
    const plain = { total: 5000 } as ScoreState;
    expect(isPracticeResult([plain])).toBe(false);
    expect(isPracticeResult([plain, { ...plain, stage: { practice: true } } as ScoreState])).toBe(true);
    expect(starsFor(10000)).toBe(5);
    expect(starsFor(5000)).toBe(2.5);
  });
});
