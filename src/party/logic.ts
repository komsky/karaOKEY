import { t, fmtNumber, type MsgKey } from "../i18n";

/** Mode card with translated name / tagline / needs (read at render time, so they follow the language). */
function modeEntry(id: PartyMode, color: string, needs: MsgKey, prefix = "mode"): ModeInfo {
  return {
    id,
    color,
    get name() {
      return t(`${prefix}.${id}.name` as MsgKey);
    },
    get tagline() {
      return t(`${prefix}.${id}.tagline` as MsgKey);
    },
    get needs() {
      return t(needs);
    },
  };
}
/**
 * Party game rules as pure functions (no React, no stores): team rotation for Pass the Mic,
 * line-score attribution, blind sections, race winners, wheel candidates, night stats.
 * Unit-tested in logic.test.ts.
 */

export type PartyMode = "classic" | "passmic" | "blind" | "race" | "wheel" | "tournament";
export type TeamId = "A" | "B";

export interface TeamInfo {
  id: TeamId;
  name: string;
  color: string;
}
export const TEAMS: Record<TeamId, TeamInfo> = {
  A: { id: "A", get name() { return t("team.A"); }, color: "#FF3D8B" },
  B: { id: "B", get name() { return t("team.B"); }, color: "#3DE0FF" },
};
export const TEAM_IDS: TeamId[] = ["A", "B"];

export interface ModeOptions {
  /** Pass the Mic: lines each singer holds the mic for */
  linesPerTurn: number;
  /** Pass the Mic: 1 = the teams share one mic and alternate; 2 = one mic per team, both sing */
  mics: 1 | 2;
  /** Blind: hide notes for the whole song or for random sections */
  blindScope: "song" | "sections";
  /** Blind: points multiplier for hidden lines */
  blindBonus: number;
  /** First to N: target score */
  target: number;
  /** First to N: play it as Pass the Mic teams */
  raceTeams: boolean;
  /** Song wheel: only songs not sung tonight */
  wheelFresh: boolean;
  /** Song wheel: also pick the singer */
  wheelSinger: boolean;
  /** Tournament: 1 = singers take turns on one mic, 2 = both sing at once */
  tourMics: 1 | 2;
  /** Tournament: bracket seeding */
  tourSeeding: "random" | "scores";
  /** Tournament: who picks each match's song */
  tourPick: "wheel" | "host";
}

export const DEFAULT_OPTIONS: ModeOptions = {
  linesPerTurn: 2,
  mics: 1,
  blindScope: "sections",
  blindBonus: 1.5,
  target: 5000,
  raceTeams: false,
  wheelFresh: true,
  wheelSinger: true,
  tourMics: 1,
  tourSeeding: "random",
  tourPick: "wheel",
};

export interface TeamLineup {
  A: string[];
  B: string[];
}

/** Rules frozen onto a song when it starts, so a mid-song mode change cannot rewrite history. */
export interface RoundRules {
  mode: PartyMode;
  teams?: TeamLineup;
  linesPerTurn: number;
  mics: 1 | 2;
  blind?: { scope: "song" | "sections"; bonus: number; seed: number };
  target?: number;
}

export interface ModeInfo {
  id: PartyMode;
  name: string;
  tagline: string;
  color: string;
  /** what the mode needs */
  needs: string;
}
export const MODES: ModeInfo[] = [
  modeEntry("classic", "#A98BFF", "mode.anyMics"),
  modeEntry("passmic", "#FF3D8B", "mode.passmic.needs"),
  modeEntry("blind", "#3DE0FF", "mode.anyMics"),
  modeEntry("race", "#FFC53D", "mode.anyMics"),
  modeEntry("wheel", "#7CF0A9", "mode.anyMics"),
  modeEntry("tournament", "#FF8A3D", "party.mode.tournament.needs", "party.mode"),
];
export const modeInfo = (m: PartyMode | undefined) => MODES.find((x) => x.id === (m ?? "classic")) ?? MODES[0];

export function raceName(target: number) {
  return t("mode.raceName", { n: fmtNumber(target) });
}

export function usesTeams(r: Pick<RoundRules, "mode" | "teams"> | undefined): boolean {
  return !!r && (r.mode === "passmic" || r.mode === "race") && !!r.teams && r.teams.A.length + r.teams.B.length > 0;
}

/**
 * Team lineup from explicit choices; unassigned players balance the smaller team (A first).
 * Keeps the order players were added in.
 */
export function splitTeams(playerIds: string[], teamOf: Record<string, TeamId | undefined>): TeamLineup {
  const t: TeamLineup = { A: [], B: [] };
  for (const id of playerIds) {
    const want = teamOf[id];
    if (want) t[want].push(id);
  }
  for (const id of playerIds) {
    if (teamOf[id]) continue;
    (t.A.length <= t.B.length ? t.A : t.B).push(id);
  }
  return t;
}

/** Shuffle singers into two balanced teams. */
export function shuffleTeams(playerIds: string[], rand: () => number = Math.random): Record<string, TeamId> {
  const ids = playerIds.slice();
  for (let i = ids.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [ids[i], ids[j]] = [ids[j], ids[i]];
  }
  const out: Record<string, TeamId> = {};
  ids.forEach((id, i) => (out[id] = i % 2 ? "B" : "A"));
  return out;
}

export function rulesFor(
  mode: PartyMode,
  opts: ModeOptions,
  playerIds: string[],
  teamOf: Record<string, TeamId | undefined>,
  seed: number,
): RoundRules {
  const r: RoundRules = { mode, linesPerTurn: clampInt(opts.linesPerTurn, 1, 8), mics: opts.mics === 2 ? 2 : 1 };
  if (mode === "passmic" || (mode === "race" && opts.raceTeams)) r.teams = splitTeams(playerIds, teamOf);
  if (mode === "blind") r.blind = { scope: opts.blindScope, bonus: opts.blindBonus, seed };
  if (mode === "race") r.target = Math.max(100, Math.round(opts.target));
  return r;
}

/* ------------------------------------------------------------------ pass the mic */

export interface LineSpan {
  start: number;
  end: number;
}

/** One stretch of lines sung by one person on one mic. `toLine` is exclusive. */
export interface Turn {
  mic: number;
  team: TeamId;
  playerId: string;
  fromLine: number;
  toLine: number;
  start: number;
  end: number;
}

/**
 * Who holds which mic for which lines.
 * - 1 mic: chunks of `linesPerTurn` lines alternate A, B, A, B...; within a team the members rotate.
 * - 2 mics: mic 0 = team A, mic 1 = team B (an empty team takes no mic), both sing every line;
 *   members rotate every chunk.
 * An empty team is skipped (the other team sings everything).
 */
export function buildTurns(lines: LineSpan[], teams: TeamLineup, linesPerTurn: number, mics: 1 | 2): Turn[] {
  const n = clampInt(linesPerTurn, 1, 8);
  const chunks = Math.ceil(lines.length / n);
  const turns: Turn[] = [];
  const span = (k: number) => {
    const fromLine = k * n;
    const toLine = Math.min(lines.length, fromLine + n);
    return { fromLine, toLine, start: lines[fromLine].start, end: lines[toLine - 1].end };
  };
  if (!teams.A.length && !teams.B.length) return turns;
  if (mics === 2) {
    let mic = 0;
    TEAM_IDS.forEach((team) => {
      const members = teams[team];
      if (!members.length) return;
      for (let k = 0; k < chunks; k++) turns.push({ mic, team, playerId: members[k % members.length], ...span(k) });
      mic++;
    });
    return turns;
  }
  const seen: Record<TeamId, number> = { A: 0, B: 0 };
  for (let k = 0; k < chunks; k++) {
    let team: TeamId = k % 2 ? "B" : "A";
    if (!teams[team].length) team = team === "A" ? "B" : "A";
    const members = teams[team];
    turns.push({ mic: 0, team, playerId: members[seen[team]++ % members.length], ...span(k) });
  }
  return turns;
}

/** Seconds of warning before a switch ("Pass the mic to ...!"). */
export const PASS_LEAD = 3;

export interface MicMoment {
  current?: Turn;
  /** set while the pass banner should show */
  next?: Turn;
  /** seconds until `next` starts */
  inSec?: number;
}

/** Who is on the mic at song time `t`, and whether a pass is coming up. */
export function micMoment(turns: Turn[], mic: number, t: number, lead = PASS_LEAD): MicMoment {
  const mine = turns.filter((x) => x.mic === mic);
  if (!mine.length) return {};
  let i = mine.findIndex((x) => t < x.end);
  if (i < 0) return { current: mine[mine.length - 1] };
  // between turns the outgoing singer still "has" the mic until the next turn starts
  if (i > 0 && t < mine[i].start) i--;
  const current = mine[i];
  const nx = mine[i + 1];
  if (nx && nx.playerId !== current.playerId) {
    const from = Math.min(current.end, nx.start - lead);
    if (t >= from && t < nx.start) return { current, next: nx, inSec: Math.max(0, nx.start - t) };
  }
  return { current };
}

export interface LineScored {
  lineIndex: number;
  score: number;
}
export interface ResultLike {
  total: number;
  lines: LineScored[];
}

/**
 * Split one mic's score between the people who held it: each finished line's points go to its turn's
 * singer, then the shares are scaled so they add up to the mic's total (rounding goes to the biggest share).
 */
export function attribute(result: ResultLike, turns: Turn[], mic: number): Map<string, number> {
  const mine = turns.filter((x) => x.mic === mic);
  const raw = new Map<string, number>();
  for (const t of mine) if (!raw.has(t.playerId)) raw.set(t.playerId, 0);
  let sum = 0;
  for (const l of result.lines) {
    const t = mine.find((x) => l.lineIndex >= x.fromLine && l.lineIndex < x.toLine);
    if (!t || !(l.score > 0)) continue;
    raw.set(t.playerId, (raw.get(t.playerId) ?? 0) + l.score);
    sum += l.score;
  }
  const total = Math.max(0, Math.round(result.total));
  const out = new Map<string, number>();
  if (!mine.length) return out;
  if (sum <= 0) {
    for (const id of raw.keys()) out.set(id, 0);
    if (total > 0) out.set(mine[0].playerId, total);
    return out;
  }
  let given = 0;
  let top = "";
  for (const [id, v] of raw) {
    const share = Math.floor((v / sum) * total);
    out.set(id, share);
    given += share;
    if (!top || v > (raw.get(top) ?? 0)) top = id;
  }
  out.set(top, (out.get(top) ?? 0) + (total - given));
  return out;
}

/** Points per singer and per team across all mics. */
export function teamScores(results: ResultLike[], turns: Turn[], teams: TeamLineup) {
  const perPlayer = new Map<string, number>();
  results.forEach((r, mic) => {
    for (const [id, v] of attribute(r, turns, mic)) perPlayer.set(id, (perPlayer.get(id) ?? 0) + v);
  });
  const team: Record<TeamId, number> = { A: 0, B: 0 };
  for (const id of TEAM_IDS) for (const p of teams[id]) team[id] += perPlayer.get(p) ?? 0;
  return { perPlayer, team };
}

/* ------------------------------------------------------------------ blind round */

/** Small deterministic PRNG so a song's blind sections are the same on every render. */
export function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function hashString(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

/** Lines that are sung blind: all of them, or random blocks of 2-3 lines (never the first block). */
export function blindLines(lineCount: number, scope: "song" | "sections", seed: number): Set<number> {
  const out = new Set<number>();
  if (scope === "song") {
    for (let i = 0; i < lineCount; i++) out.add(i);
    return out;
  }
  const rand = mulberry32(seed);
  const blocks: [number, number][] = [];
  for (let i = 0; i < lineCount; ) {
    const len = 2 + Math.floor(rand() * 2);
    blocks.push([i, Math.min(lineCount, i + len)]);
    i += len;
  }
  const picked = blocks.map((_, i) => i > 0 && rand() < 0.45);
  // at least one blind block, and never two in a row: everyone gets a breather
  for (let i = 1; i < picked.length; i++) if (picked[i] && picked[i - 1]) picked[i] = false;
  if (blocks.length > 1 && !picked.some(Boolean)) picked[Math.min(blocks.length - 1, 1 + Math.floor(rand() * (blocks.length - 1)))] = true;
  if (blocks.length === 1) picked[0] = true;
  blocks.forEach(([a, b], i) => {
    if (picked[i]) for (let k = a; k < b; k++) out.add(k);
  });
  return out;
}

/** Time windows for the stage's `hideNotes`: a note is hidden when its start is in [start, end). */
export function blindWindows(lines: LineSpan[], blind: Set<number>): LineSpan[] {
  const out: LineSpan[] = [];
  lines.forEach((l, i) => {
    if (!blind.has(i)) return;
    const w = { start: l.start - 0.001, end: l.end };
    const prev = out[out.length - 1];
    if (prev && blind.has(i - 1)) prev.end = w.end;
    else out.push(w);
  });
  return out;
}

/** Party points: blind lines earn `bonus` times their points. */
export function blindPoints(result: ResultLike, blind: Set<number>, bonus: number): number {
  let extra = 0;
  for (const l of result.lines) if (blind.has(l.lineIndex) && l.score > 0) extra += l.score * (bonus - 1);
  return Math.round(result.total + extra);
}

/* ------------------------------------------------------------------ first to N */

export interface Contender {
  id: string;
  name: string;
  color: string;
  score: number;
}

/** The highest contender at or above the target, if any. */
export function raceWinner(cs: Contender[], target: number): Contender | undefined {
  let best: Contender | undefined;
  for (const c of cs) if (c.score >= target && (!best || c.score > best.score)) best = c;
  return best;
}

/* ------------------------------------------------------------------ song wheel */

/** Songs the wheel may land on: not sung tonight when `fresh` (falls back to all when nothing is left). */
export function wheelCandidates<T extends { id: string }>(songs: T[], sungIds: Iterable<string>, fresh: boolean): T[] {
  if (!fresh) return songs.slice();
  const sung = new Set(sungIds);
  const left = songs.filter((s) => !sung.has(s.id));
  return left.length ? left : songs.slice();
}

/**
 * Wheel geometry: rotation (degrees, clockwise) that lands slice `index` of `n` under the top pointer
 * after `turns` full spins, starting from `from` degrees.
 */
export function wheelRotation(index: number, n: number, from: number, turns = 5, jitter = 0): number {
  const slice = 360 / n;
  // slice i spans [i*slice, (i+1)*slice) clockwise from the top; rotating by -centre puts it on top
  const centre = index * slice + slice / 2 + jitter * slice * 0.35;
  const base = from - (((from % 360) + 360) % 360);
  let target = base + 360 * turns + (360 - centre);
  while (target - from < 360 * turns) target += 360;
  return target;
}

/* ------------------------------------------------------------------ night stats */

export interface StatPerf {
  playerId: string;
  name: string;
  color: string;
  total: number;
  team?: TeamId;
}
export interface StatItem {
  title: string;
  mode?: PartyMode;
  perfs: StatPerf[];
  teams?: Record<TeamId, number>;
  winner?: { name: string; color: string };
}

export interface ModeStat {
  mode: PartyMode;
  songs: number;
  best?: { name: string; color: string; total: number; title: string };
}

/** Songs and best performance per mode, in MODES order, only modes that were played. */
export function modeStats(history: StatItem[]): ModeStat[] {
  const m = new Map<PartyMode, ModeStat>();
  for (const h of history) {
    const mode = h.mode ?? "classic";
    const s = m.get(mode) ?? { mode, songs: 0 };
    s.songs++;
    for (const p of h.perfs) if (!s.best || p.total > s.best.total) s.best = { name: p.name, color: p.color, total: p.total, title: h.title };
    m.set(mode, s);
  }
  return MODES.map((x) => m.get(x.id)).filter((x): x is ModeStat => !!x);
}

/** Team totals and round wins across the night (only songs played in teams). */
export function teamTotals(history: StatItem[]) {
  const total: Record<TeamId, number> = { A: 0, B: 0 };
  const wins: Record<TeamId, number> = { A: 0, B: 0 };
  let rounds = 0;
  for (const h of history) {
    if (!h.teams) continue;
    rounds++;
    total.A += h.teams.A;
    total.B += h.teams.B;
    if (h.teams.A !== h.teams.B) wins[h.teams.A > h.teams.B ? "A" : "B"]++;
  }
  return { total, wins, rounds };
}

function clampInt(v: number, lo: number, hi: number) {
  return Math.max(lo, Math.min(hi, Math.round(Number.isFinite(v) ? v : lo)));
}
