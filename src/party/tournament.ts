/**
 * Tournament bracket as pure functions (no React, no stores): seeding, byes, head-to-head duels,
 * tie-breaks and advancing winners. Unit-tested in tournament.test.ts.
 *
 * 4 singers play a 4-slot bracket (semis + final), 5-8 singers an 8-slot bracket (quarters, semis,
 * final). Missing seeds become byes for the top seeds. Each match is one song: with 1 mic the two
 * singers take turns (two legs), with 2 mics they sing it together as a duel (one run, two scores).
 */

export const TOURNEY_MIN = 4;
export const TOURNEY_MAX = 8;

export type Seeding = "random" | "scores";
export type SongPick = "wheel" | "host";
/** How a match was settled. */
export type DecidedBy = "score" | "line" | "seed" | "bye";

export interface Leg {
  /** song score */
  total: number;
  /** best line perfection 0..1 (tie-break) */
  line: number;
}

export interface Match {
  id: string;
  /** 0 = first round */
  round: number;
  /** position within the round, top to bottom */
  slot: number;
  a?: string;
  b?: string;
  songId?: string;
  /** results per playerId once they have sung */
  legs: Record<string, Leg>;
  winner?: string;
  decidedBy?: DecidedBy;
}

export interface Tournament {
  id: string;
  /** player ids by seed: seeds[0] is seed 1 */
  seeds: string[];
  /** bracket slots: 4 or 8 */
  size: 4 | 8;
  rounds: number;
  matches: Match[];
  mics: 1 | 2;
  seeding: Seeding;
  pick: SongPick;
  championId?: string;
  /** the match that was settled most recently (for the result banner) */
  lastDecided?: string;
  startedAt: number;
}

/** Seed positions in bracket order (1 v 8, 4 v 5, 2 v 7, 3 v 6) so seeds 1 and 2 can only meet in the final. */
export function bracketOrder(size: number): number[] {
  let order = [1];
  while (order.length < size) {
    const n = order.length * 2 + 1;
    order = order.flatMap((s) => [s, n - s]);
  }
  return order;
}

/** Seed order: shuffled, or by tonight's points (highest first; singers without points shuffled after). */
export function seedOrder(playerIds: string[], seeding: Seeding, points: Record<string, number> = {}, rand: () => number = Math.random): string[] {
  const ids = playerIds.slice();
  for (let i = ids.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [ids[i], ids[j]] = [ids[j], ids[i]];
  }
  if (seeding === "random") return ids;
  // stable sort over the shuffled order: equal points stay random
  return ids.map((id, i) => ({ id, i, p: points[id] ?? -1 })).sort((x, y) => y.p - x.p || x.i - y.i).map((x) => x.id);
}

export function roundsFor(size: number) {
  return Math.round(Math.log2(size));
}

/** Build the bracket for 4-8 seeded singers; first-round byes are settled right away. */
export function createTournament(
  seeds: string[],
  opts: { mics: 1 | 2; seeding: Seeding; pick: SongPick; id?: string; now?: number },
): Tournament {
  if (seeds.length < TOURNEY_MIN || seeds.length > TOURNEY_MAX) throw new Error(`a tournament needs ${TOURNEY_MIN}-${TOURNEY_MAX} singers`);
  const size: 4 | 8 = seeds.length <= 4 ? 4 : 8;
  const rounds = roundsFor(size);
  const order = bracketOrder(size);
  const matches: Match[] = [];
  for (let r = 0; r < rounds; r++) {
    const count = size >> (r + 1);
    for (let s = 0; s < count; s++) {
      const m: Match = { id: `r${r}m${s}`, round: r, slot: s, legs: {} };
      if (r === 0) {
        m.a = seeds[order[s * 2] - 1];
        m.b = seeds[order[s * 2 + 1] - 1];
      }
      matches.push(m);
    }
  }
  let t: Tournament = { id: opts.id ?? `t${(opts.now ?? Date.now()).toString(36)}`, seeds: seeds.slice(), size, rounds, matches, mics: opts.mics, seeding: opts.seeding, pick: opts.pick, startedAt: opts.now ?? Date.now() };
  for (const m of matches.filter((x) => x.round === 0)) {
    const only = m.a && !m.b ? m.a : !m.a && m.b ? m.b : undefined;
    if (only) t = settle(t, m.id, only, "bye");
  }
  return { ...t, lastDecided: undefined };
}

export const matchById = (t: Tournament, id: string) => t.matches.find((m) => m.id === id);
export const seedOf = (t: Tournament, playerId: string) => t.seeds.indexOf(playerId) + 1;

/** The next match to sing: earliest round first, top to bottom; undefined when the champion is known. */
export function nextMatch(t: Tournament): Match | undefined {
  return t.matches.filter((m) => !m.winner && m.a && m.b).sort((x, y) => x.round - y.round || x.slot - y.slot)[0];
}

/** Who sings the next leg of a match (1 mic: a then b; 2 mics: both). Empty once both have sung. */
export function legSingers(t: Tournament, m: Match): string[] {
  const both = [m.a, m.b].filter((x): x is string => !!x);
  const left = both.filter((id) => !m.legs[id]);
  if (!left.length) return [];
  return t.mics === 2 ? left : [left[0]];
}

/** Winner of two legs: higher score, then better best line, then the better seed. */
export function decide(t: Tournament, m: Match): { winner: string; by: DecidedBy } | undefined {
  if (!m.a || !m.b) return undefined;
  const la = m.legs[m.a];
  const lb = m.legs[m.b];
  if (!la || !lb) return undefined;
  if (la.total !== lb.total) return { winner: la.total > lb.total ? m.a : m.b, by: "score" };
  if (Math.abs(la.line - lb.line) > 1e-9) return { winner: la.line > lb.line ? m.a : m.b, by: "line" };
  return { winner: seedOf(t, m.a) <= seedOf(t, m.b) ? m.a : m.b, by: "seed" };
}

/** Set a match winner and move them into the next round (or crown them). */
export function settle(t: Tournament, matchId: string, winner: string, by: DecidedBy): Tournament {
  const m = matchById(t, matchId);
  if (!m) return t;
  let matches = t.matches.map((x) => (x.id === matchId ? { ...x, winner, decidedBy: by } : x));
  let championId = t.championId;
  if (m.round === t.rounds - 1) championId = winner;
  else {
    const nid = `r${m.round + 1}m${m.slot >> 1}`;
    matches = matches.map((x) => (x.id === nid ? { ...x, [m.slot % 2 ? "b" : "a"]: winner } : x));
  }
  return { ...t, matches, championId, lastDecided: matchId };
}

/** Store a singer's result for a match; settles the match once both have sung. */
export function reportLeg(t: Tournament, matchId: string, playerId: string, leg: Leg): Tournament {
  const m = matchById(t, matchId);
  if (!m || m.winner || (playerId !== m.a && playerId !== m.b)) return t;
  const upd = { ...m, legs: { ...m.legs, [playerId]: leg } };
  const t2 = { ...t, matches: t.matches.map((x) => (x.id === matchId ? upd : x)) };
  const d = decide(t2, upd);
  return d ? settle(t2, matchId, d.winner, d.by) : t2;
}

export function setMatchSong(t: Tournament, matchId: string, songId: string | undefined): Tournament {
  return { ...t, matches: t.matches.map((m) => (m.id === matchId ? { ...m, songId } : m)) };
}

/** "final" | "semi" | "quarter" for round `r` of `rounds`. */
export function roundKind(r: number, rounds: number): "final" | "semi" | "quarter" {
  const fromEnd = rounds - 1 - r;
  return fromEnd === 0 ? "final" : fromEnd === 1 ? "semi" : "quarter";
}

/** Matches a singer won by actually singing (byes do not count). */
export function winsOf(t: Tournament, playerId: string): number {
  return t.matches.filter((m) => m.winner === playerId && m.decidedBy !== "bye").length;
}
