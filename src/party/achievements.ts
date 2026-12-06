/**
 * Achievements as pure functions over the night's history (no React, no stores).
 * `unlockedTonight` replays the night in order; `newUnlocks` says what the latest song unlocked.
 * All-time persistence lives in src/state/achievements.ts. Unit-tested in achievements.test.ts.
 */

export type AchId = "first" | "golden" | "perfect5" | "comeback" | "duet" | "owl" | "polyglot" | "marathon" | "pitch" | "champion";

/** Display order (also the order badges are drawn in). */
export const ACHIEVEMENTS: AchId[] = ["first", "golden", "perfect5", "pitch", "comeback", "duet", "owl", "polyglot", "marathon", "champion"];

export const ACH_COLOR: Record<AchId, string> = {
  first: "#7CF0A9",
  golden: "#FFC53D",
  perfect5: "#3DE0FF",
  pitch: "#A98BFF",
  comeback: "#FF8A3D",
  duet: "#FF3D8B",
  owl: "#8BA8FF",
  polyglot: "#3DE0FF",
  marathon: "#7CF0A9",
  champion: "#FFC53D",
};

export interface AchPerf {
  playerId: string;
  name: string;
  color: string;
  total: number;
  difficulty?: "easy" | "normal" | "hard";
  /** golden notes hit (>= 50% credit) / in the song */
  golden?: { hit: number; total: number };
  /** 0..1 time-weighted note credit */
  notesPct?: number;
  /** lines rated "perfect" */
  perfectLines?: number;
}

export interface AchItem {
  /** epoch ms the song was sung */
  at: number;
  /** song language as written in the chart (#LANGUAGE) */
  lang?: string;
  /** "duet" when two singers sang the two parts of a duet */
  sing?: "solo" | "duel" | "duet";
  perfs: AchPerf[];
  /** playerId crowned tournament champion by this song */
  champion?: string;
}

export interface Unlock {
  playerId: string;
  name: string;
  color: string;
  id: AchId;
}

export const PERFECT_LINES_GOAL = 5;
export const MARATHON_SONGS = 5;
export const PITCH_PERFECT = 0.95;
/** comeback needs a real field: at least this many singers on the board when you were last */
export const COMEBACK_FIELD = 3;

/** "en" | "pl" | other lower-case code from a free-text #LANGUAGE value. */
export function langCode(lang?: string): string | undefined {
  const s = (lang ?? "").trim().toLowerCase();
  if (!s) return undefined;
  if (/^(en|eng|english|angielski)\b/.test(s)) return "en";
  if (/^(pl|pol|polish|polski)\b/.test(s)) return "pl";
  return s.slice(0, 12);
}

/** Midnight to 5 am local time. */
export function isNightOwl(at: number): boolean {
  const h = new Date(at).getHours();
  return h >= 0 && h < 5;
}

interface PlayerTrack {
  songs: number;
  langs: Set<string>;
  wasLast: boolean;
  got: Set<AchId>;
}

/**
 * Replay the night: for each song (in order) the achievements its singers unlocked.
 * Returns one list per history item (same order).
 */
export function unlocksPerSong(history: AchItem[]): Unlock[][] {
  const track = new Map<string, PlayerTrack>();
  const totals = new Map<string, number>();
  const get = (id: string) => {
    let p = track.get(id);
    if (!p) track.set(id, (p = { songs: 0, langs: new Set(), wasLast: false, got: new Set() }));
    return p;
  };
  const out: Unlock[][] = [];
  const seen = new Map<string, AchPerf>();
  for (const item of history) {
    const got: Unlock[] = [];
    const grant = (perf: AchPerf, id: AchId) => {
      const p = get(perf.playerId);
      if (p.got.has(id)) return;
      p.got.add(id);
      got.push({ playerId: perf.playerId, name: perf.name, color: perf.color, id });
    };
    // standings before this song: who is last?
    if (totals.size >= COMEBACK_FIELD) {
      const min = Math.min(...totals.values());
      const lastOnes = [...totals].filter(([, v]) => v === min);
      if (lastOnes.length < totals.size) for (const [id] of lastOnes) get(id).wasLast = true;
    }
    const lang = langCode(item.lang);
    for (const perf of item.perfs) {
      const p = get(perf.playerId);
      p.songs++;
      if (lang) p.langs.add(lang);
      totals.set(perf.playerId, (totals.get(perf.playerId) ?? 0) + perf.total);
      grant(perf, "first");
      if (perf.golden && perf.golden.total > 0 && perf.golden.hit >= perf.golden.total) grant(perf, "golden");
      if ((perf.perfectLines ?? 0) >= PERFECT_LINES_GOAL) grant(perf, "perfect5");
      if (perf.difficulty === "hard" && (perf.notesPct ?? 0) >= PITCH_PERFECT) grant(perf, "pitch");
      if (item.sing === "duet" && item.perfs.length >= 2) grant(perf, "duet");
      if (isNightOwl(item.at)) grant(perf, "owl");
      if (p.langs.has("en") && p.langs.has("pl")) grant(perf, "polyglot");
      if (p.songs >= MARATHON_SONGS) grant(perf, "marathon");
      seen.set(perf.playerId, perf);
    }
    // the champion may have sung an earlier leg (1-mic final): credit them all the same
    const champ = item.champion && (item.perfs.find((p) => p.playerId === item.champion) ?? seen.get(item.champion));
    if (champ) grant(champ, "champion");
    // standings after: last-at-some-point singer now on top
    if (totals.size >= COMEBACK_FIELD) {
      const max = Math.max(...totals.values());
      const leaders = [...totals].filter(([, v]) => v === max);
      if (leaders.length === 1) {
        const [id] = leaders[0];
        const perf = item.perfs.find((x) => x.playerId === id);
        if (perf && get(id).wasLast) grant(perf, "comeback");
      }
    }
    out.push(got);
  }
  return out;
}

/** What the latest song unlocked. */
export function newUnlocks(history: AchItem[]): Unlock[] {
  const all = unlocksPerSong(history);
  return all[all.length - 1] ?? [];
}

/** Achievements per playerId over the whole night, in unlock order. */
export function unlockedTonight(history: AchItem[]): Map<string, AchId[]> {
  const m = new Map<string, AchId[]>();
  for (const list of unlocksPerSong(history)) for (const u of list) m.set(u.playerId, [...(m.get(u.playerId) ?? []), u.id]);
  return m;
}

/** Per-song stats for achievements from a stage result (ScoreState + optional stage extras). */
export function perfStats(r: { lines?: { rating: string }[]; stage?: { goldenHit: number; goldenTotal: number; notesHitPct: number } } | undefined) {
  if (!r) return {};
  return {
    perfectLines: (r.lines ?? []).filter((l) => l.rating === "perfect").length,
    ...(r.stage ? { golden: { hit: r.stage.goldenHit, total: r.stage.goldenTotal }, notesPct: r.stage.notesHitPct } : {}),
  };
}
