import { describe, expect, it } from "vitest";
import {
  attribute,
  blindLines,
  blindPoints,
  blindWindows,
  buildTurns,
  micMoment,
  modeStats,
  raceWinner,
  rulesFor,
  DEFAULT_OPTIONS,
  shuffleTeams,
  splitTeams,
  teamScores,
  teamTotals,
  usesTeams,
  wheelCandidates,
  wheelRotation,
  mulberry32,
} from "./logic";

/** 8 lines, 4 s each with a 1 s gap: line i = [5i, 5i+4] */
const LINES = Array.from({ length: 8 }, (_, i) => ({ start: i * 5, end: i * 5 + 4 }));

describe("teams", () => {
  it("keeps explicit picks and balances the rest", () => {
    expect(splitTeams(["a", "b", "c", "d", "e"], { a: "B", b: "B" })).toEqual({ A: ["c", "d", "e"], B: ["a", "b"] });
    expect(splitTeams(["a", "b", "c"], {})).toEqual({ A: ["a", "c"], B: ["b"] });
  });
  it("shuffles into balanced teams", () => {
    const t = shuffleTeams(["a", "b", "c", "d", "e"], mulberry32(3));
    const a = Object.values(t).filter((x) => x === "A").length;
    expect(a).toBe(3);
    expect(Object.keys(t).sort()).toEqual(["a", "b", "c", "d", "e"]);
  });
  it("freezes rules per mode", () => {
    const ids = ["a", "b"];
    expect(usesTeams(rulesFor("passmic", DEFAULT_OPTIONS, ids, {}, 1))).toBe(true);
    expect(usesTeams(rulesFor("race", DEFAULT_OPTIONS, ids, {}, 1))).toBe(false);
    expect(usesTeams(rulesFor("race", { ...DEFAULT_OPTIONS, raceTeams: true }, ids, {}, 1))).toBe(true);
    expect(rulesFor("race", DEFAULT_OPTIONS, ids, {}, 1).target).toBe(5000);
    expect(rulesFor("blind", DEFAULT_OPTIONS, ids, {}, 7).blind).toEqual({ scope: "sections", bonus: 1.5, seed: 7 });
    expect(rulesFor("classic", DEFAULT_OPTIONS, ids, {}, 1)).toEqual({ mode: "classic", linesPerTurn: 2, mics: 1 });
  });
});

describe("pass the mic rotation", () => {
  it("one mic: teams alternate per chunk, members rotate within the team", () => {
    const turns = buildTurns(LINES, { A: ["ann", "abe"], B: ["bob"] }, 2, 1);
    expect(turns.map((t) => `${t.team}:${t.playerId}:${t.fromLine}-${t.toLine}`)).toEqual([
      "A:ann:0-2",
      "B:bob:2-4",
      "A:abe:4-6",
      "B:bob:6-8",
    ]);
    expect(turns[1]).toMatchObject({ start: 10, end: 19, mic: 0 });
  });
  it("one line per turn and a ragged last chunk", () => {
    const turns = buildTurns(LINES.slice(0, 5), { A: ["a"], B: ["b"] }, 3, 1);
    expect(turns.map((t) => [t.playerId, t.fromLine, t.toLine])).toEqual([
      ["a", 0, 3],
      ["b", 3, 5],
    ]);
    expect(buildTurns(LINES.slice(0, 3), { A: ["a"], B: ["b"] }, 1, 1).map((t) => t.playerId)).toEqual(["a", "b", "a"]);
  });
  it("one mic with an empty team: the other team sings everything", () => {
    const turns = buildTurns(LINES, { A: [], B: ["x", "y"] }, 4, 1);
    expect(turns.map((t) => t.playerId)).toEqual(["x", "y"]);
    expect(buildTurns(LINES, { A: [], B: [] }, 2, 1)).toEqual([]);
  });
  it("two mics: one per team, both rotate every chunk", () => {
    const turns = buildTurns(LINES, { A: ["a1", "a2"], B: ["b1", "b2", "b3"] }, 4, 2);
    expect(turns.filter((t) => t.mic === 0).map((t) => t.playerId)).toEqual(["a1", "a2"]);
    expect(turns.filter((t) => t.mic === 1).map((t) => t.playerId)).toEqual(["b1", "b2"]);
  });
  it("announces the pass a few seconds before the switch", () => {
    const turns = buildTurns(LINES, { A: ["a"], B: ["b"] }, 2, 1);
    // turn 0 = lines 0-1 (0..9 s), turn 1 starts at 10 s
    expect(micMoment(turns, 0, 1)).toEqual({ current: turns[0] });
    expect(micMoment(turns, 0, 6.5).next).toBeUndefined();
    const m = micMoment(turns, 0, 7.5);
    expect(m.current).toBe(turns[0]);
    expect(m.next).toBe(turns[1]);
    expect(m.inSec).toBeCloseTo(2.5);
    // in the gap the outgoing singer still holds it
    expect(micMoment(turns, 0, 9.5).current).toBe(turns[0]);
    expect(micMoment(turns, 0, 10).current).toBe(turns[1]);
    expect(micMoment(turns, 0, 99)).toEqual({ current: turns[3] });
    expect(micMoment([], 0, 1)).toEqual({});
  });
  it("no banner when the same person keeps the mic", () => {
    const turns = buildTurns(LINES, { A: ["solo"], B: [] }, 2, 2);
    expect(micMoment(turns, 0, 9).next).toBeUndefined();
  });
});

describe("scoring attribution", () => {
  const turns = buildTurns(LINES, { A: ["a"], B: ["b"] }, 2, 1);
  it("line points go to whoever held the mic, scaled to the mic total", () => {
    const r = { total: 1000, lines: [0, 1, 2, 3].map((lineIndex) => ({ lineIndex, score: [100, 100, 300, 300][lineIndex] })) };
    const m = attribute(r, turns, 0);
    expect(m.get("a")).toBe(250);
    expect(m.get("b")).toBe(750);
    expect([...m.values()].reduce((x, y) => x + y)).toBe(1000);
  });
  it("rounding never loses points", () => {
    const r = { total: 1001, lines: [0, 2, 4].map((lineIndex) => ({ lineIndex, score: 1 })) };
    const m = attribute(r, turns, 0);
    expect((m.get("a") ?? 0) + (m.get("b") ?? 0)).toBe(1001);
  });
  it("team totals across two mics", () => {
    const t2 = buildTurns(LINES, { A: ["a1", "a2"], B: ["b1"] }, 4, 2);
    const s = teamScores(
      [
        { total: 600, lines: [{ lineIndex: 0, score: 200 }, { lineIndex: 5, score: 400 }] },
        { total: 300, lines: [{ lineIndex: 1, score: 300 }] },
      ],
      t2,
      { A: ["a1", "a2"], B: ["b1"] },
    );
    expect(s.perPlayer.get("a1")).toBe(200);
    expect(s.perPlayer.get("a2")).toBe(400);
    expect(s.team).toEqual({ A: 600, B: 300 });
  });
  it("a total without line detail goes to the first singer", () => {
    expect(attribute({ total: 50, lines: [] }, turns, 0).get("a")).toBe(50);
  });
});

describe("blind round", () => {
  it("whole song", () => {
    expect([...blindLines(4, "song", 1)]).toEqual([0, 1, 2, 3]);
  });
  it("sections: deterministic, never the first block, never two blocks in a row, at least one", () => {
    for (let seed = 1; seed < 60; seed++) {
      const a = blindLines(20, "sections", seed);
      expect([...a]).toEqual([...blindLines(20, "sections", seed)]);
      expect(a.size).toBeGreaterThan(0);
      expect(a.has(0)).toBe(false);
      expect(a.size).toBeLessThan(20);
    }
    expect(blindLines(2, "sections", 4).size).toBe(2);
  });
  it("windows cover the blind lines, merging neighbours", () => {
    const w = blindWindows(LINES, new Set([2, 3, 6]));
    expect(w).toEqual([
      { start: 9.999, end: 19 },
      { start: 29.999, end: 34 },
    ]);
  });
  it("bonus only on blind lines", () => {
    const r = { total: 1000, lines: [{ lineIndex: 0, score: 400 }, { lineIndex: 1, score: 600 }] };
    expect(blindPoints(r, new Set([1]), 1.5)).toBe(1300);
    expect(blindPoints(r, new Set(), 1.5)).toBe(1000);
  });
});

describe("race, wheel, stats", () => {
  it("race winner is the best one over the target", () => {
    const c = (id: string, score: number) => ({ id, name: id, color: "#fff", score });
    expect(raceWinner([c("a", 4000), c("b", 4999)], 5000)).toBeUndefined();
    expect(raceWinner([c("a", 5200), c("b", 5100)], 5000)?.id).toBe("a");
  });
  it("wheel skips songs sung tonight, unless none are left", () => {
    const songs = [{ id: "1" }, { id: "2" }, { id: "3" }];
    expect(wheelCandidates(songs, ["1"], true).map((s) => s.id)).toEqual(["2", "3"]);
    expect(wheelCandidates(songs, ["1", "2", "3"], true)).toHaveLength(3);
    expect(wheelCandidates(songs, ["1"], false)).toHaveLength(3);
  });
  it("wheel rotation lands the slice under the pointer and always spins forward", () => {
    for (const [i, n, from] of [
      [0, 8, 0],
      [3, 8, 0],
      [7, 12, 1234],
      [2, 5, -90],
    ]) {
      const r = wheelRotation(i, n, from, 4);
      expect(r - from).toBeGreaterThanOrEqual(360 * 4);
      const slice = 360 / n;
      const atTop = (((360 - (r % 360)) % 360) + 360) % 360; // wheel angle under the pointer
      expect(Math.floor(atTop / slice)).toBe(i);
    }
  });
  it("per-mode stats and team totals", () => {
    const h = [
      { title: "S1", mode: "classic" as const, perfs: [{ playerId: "a", name: "A", color: "#f00", total: 5000 }] },
      { title: "S2", mode: "passmic" as const, perfs: [{ playerId: "a", name: "A", color: "#f00", total: 3000, team: "A" as const }], teams: { A: 3000, B: 4000 } },
      { title: "S3", mode: "passmic" as const, perfs: [], teams: { A: 2000, B: 1000 } },
      { title: "S4", perfs: [{ playerId: "b", name: "B", color: "#0f0", total: 7000 }] },
    ];
    const ms = modeStats(h);
    expect(ms.map((m) => [m.mode, m.songs, m.best?.total])).toEqual([
      ["classic", 2, 7000],
      ["passmic", 2, 3000],
    ]);
    expect(teamTotals(h)).toEqual({ total: { A: 5000, B: 5000 }, wins: { A: 1, B: 1 }, rounds: 2 });
  });
});

describe("two mics with an empty team", () => {
  it("the only team takes mic 0", () => {
    const turns = buildTurns(LINES, { A: [], B: ["b"] }, 4, 2);
    expect(turns.every((t) => t.mic === 0 && t.team === "B")).toBe(true);
  });
});
