import { describe, expect, it } from "vitest";
import { bracketOrder, createTournament, decide, legSingers, nextMatch, reportLeg, roundKind, seedOrder, winsOf, type Tournament } from "./tournament";

const ids = (n: number) => Array.from({ length: n }, (_, i) => `p${i + 1}`);
const make = (n: number, mics: 1 | 2 = 1) => createTournament(ids(n), { mics, seeding: "random", pick: "host", id: "t", now: 1 });

/** play every remaining match, the better seed (lower number) winning on score */
function playOut(t: Tournament, upset = false): Tournament {
  for (let m = nextMatch(t); m; m = nextMatch(t)) {
    const [hi, lo] = [m.a!, m.b!].sort((x, y) => t.seeds.indexOf(x) - t.seeds.indexOf(y));
    t = reportLeg(t, m.id, hi, { total: upset ? 4000 : 6000, line: 0.5 });
    t = reportLeg(t, m.id, lo, { total: 5000, line: 0.5 });
  }
  return t;
}

describe("bracket", () => {
  it("orders seeds so 1 and 2 only meet in the final", () => {
    expect(bracketOrder(4)).toEqual([1, 4, 2, 3]);
    expect(bracketOrder(8)).toEqual([1, 8, 4, 5, 2, 7, 3, 6]);
  });

  it("4 singers: two semis and a final, no byes", () => {
    const t = make(4);
    expect(t.size).toBe(4);
    expect(t.rounds).toBe(2);
    expect(t.matches.filter((m) => m.round === 0).map((m) => [m.a, m.b])).toEqual([["p1", "p4"], ["p2", "p3"]]);
    expect(t.matches.some((m) => m.decidedBy === "bye")).toBe(false);
    expect(nextMatch(t)?.id).toBe("r0m0");
  });

  it("odd counts: top seeds get byes and wait in the next round", () => {
    const t = make(5);
    expect(t.size).toBe(8);
    const byes = t.matches.filter((m) => m.decidedBy === "bye").map((m) => m.winner);
    expect(byes.sort()).toEqual(["p1", "p2", "p3"]);
    // the only real first-round match is 4 v 5
    expect(nextMatch(t)).toMatchObject({ a: "p4", b: "p5", round: 0 });
    expect(t.matches.find((m) => m.id === "r1m1")).toMatchObject({ a: "p2", b: "p3" });
    expect(t.lastDecided).toBeUndefined();
    const seven = make(7);
    expect(seven.matches.filter((m) => m.decidedBy === "bye").map((m) => m.winner)).toEqual(["p1"]);
  });

  it("plays through to a champion for every size 4..8", () => {
    for (let n = 4; n <= 8; n++) {
      const t = playOut(make(n));
      expect(t.championId).toBe("p1");
      expect(nextMatch(t)).toBeUndefined();
      // a champion sings rounds - (bye ? 1 : 0) matches
      expect(winsOf(t, "p1")).toBe(n === 4 || n === 8 ? t.rounds : t.rounds - 1);
    }
    expect(playOut(make(4), true).championId).toBe("p4"); // underdogs all the way
  });

  it("refuses fewer than 4 or more than 8 singers", () => {
    expect(() => make(3)).toThrow();
    expect(() => make(9)).toThrow();
  });
});

describe("matches", () => {
  it("1 mic: singers take turns; 2 mics: both at once", () => {
    let t = make(4, 1);
    const m = nextMatch(t)!;
    expect(legSingers(t, m)).toEqual(["p1"]);
    t = reportLeg(t, m.id, "p1", { total: 5000, line: 0.8 });
    expect(legSingers(t, t.matches[0])).toEqual(["p4"]);
    expect(t.matches[0].winner).toBeUndefined();
    const t2 = make(4, 2);
    expect(legSingers(t2, nextMatch(t2)!)).toEqual(["p1", "p4"]);
  });

  it("ties go to the best line, then the better seed", () => {
    let t = make(4);
    t = reportLeg(t, "r0m0", "p1", { total: 5000, line: 0.7 });
    t = reportLeg(t, "r0m0", "p4", { total: 5000, line: 0.9 });
    expect(t.matches[0]).toMatchObject({ winner: "p4", decidedBy: "line" });
    expect(t.matches.find((m) => m.id === "r1m0")?.a).toBe("p4");
    expect(t.lastDecided).toBe("r0m0");
    let u = make(4);
    u = reportLeg(u, "r0m1", "p3", { total: 4000, line: 0.5 });
    u = reportLeg(u, "r0m1", "p2", { total: 4000, line: 0.5 });
    expect(decide(u, u.matches[1])).toEqual({ winner: "p2", by: "seed" });
    expect(u.matches.find((m) => m.id === "r1m0")?.b).toBe("p2");
  });

  it("ignores results from singers not in the match or after it is settled", () => {
    let t = make(4);
    t = reportLeg(t, "r0m0", "p2", { total: 9999, line: 1 });
    expect(t.matches[0].legs).toEqual({});
    t = reportLeg(t, "r0m0", "p1", { total: 1, line: 0 });
    t = reportLeg(t, "r0m0", "p4", { total: 2, line: 0 });
    const again = reportLeg(t, "r0m0", "p1", { total: 9999, line: 1 });
    expect(again.matches[0].winner).toBe("p4");
  });

  it("names rounds from the end", () => {
    expect([0, 1, 2].map((r) => roundKind(r, 3))).toEqual(["quarter", "semi", "final"]);
    expect(roundKind(0, 2)).toBe("semi");
  });
});

describe("seeding", () => {
  it("by tonight's points, unknown singers after", () => {
    const order = seedOrder(["a", "b", "c", "d"], "scores", { a: 100, c: 900, d: 500 }, () => 0.3);
    expect(order.slice(0, 3)).toEqual(["c", "d", "a"]);
    expect(order[3]).toBe("b");
  });
  it("random keeps everyone", () => {
    expect(seedOrder(["a", "b", "c", "d"], "random").sort()).toEqual(["a", "b", "c", "d"]);
  });
});
