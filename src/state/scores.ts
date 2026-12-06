/**
 * High scores (top 5 per song) and the "Singers" list (names used before, songs sung, best titles).
 * Persisted through platform settings (desktop: settings.json, web: localStorage) as two small
 * JSON values: `highScores` = { [songId]: HighScore[] } and `singers` = { [nameKey]: Singer }.
 * Practice runs (route practice flag or `result.stage.practice`) are never recorded.
 */
import { create } from "zustand";
import { useEffect } from "react";
import type { SongEntry } from "../chart/types";
import type { Difficulty, ScoreState } from "../score/types";
import type { PlayerSetup } from "../ui/deps";
import { platform } from "../platform";

export const TOP_N = 5;
const BEST_TITLES = 3;

export interface HighScore {
  name: string;
  score: number;
  difficulty: Difficulty;
  /** epoch ms */
  at: number;
}

export interface Singer {
  name: string;
  /** performances recorded (practice excluded) */
  songs: number;
  /** epoch ms of the latest performance */
  lastAt: number;
  /** best songs, highest score first (one row per song) */
  best: { songId: string; title: string; score: number }[];
}

/** What recording one player's result did, for the results screen. */
export interface ScoreOutcome {
  name: string;
  score: number;
  /** 1-based place in this song's top 5, or null when it did not make the list */
  rank: number | null;
  /** rank 1 and beat a previous best (or the first score on this song) */
  newBest: boolean;
  /** previous #1 score before this run, if any */
  previousBest?: number;
}

export interface ScoresState {
  loaded: boolean;
  bySong: Record<string, HighScore[]>;
  singers: Record<string, Singer>;
  load(): Promise<void>;
  /** record a finished (non-practice) run; returns one outcome per player (null for skipped ones) */
  record(entry: SongEntry, players: PlayerSetup[], results: ScoreState[]): Promise<(ScoreOutcome | null)[]>;
  forgetSinger(name: string): void;
  clearSong(songId: string): void;
}

export const nameKey = (name: string) => name.trim().toLocaleLowerCase();

/** true when the run was a practice run (SingScreen marks every result `stage.practice`) */
export function isPracticeResult(results: ScoreState[]): boolean {
  return results.some((r) => !!(r as ScoreState & { stage?: { practice?: boolean } })?.stage?.practice);
}

/** Pure: insert a score into a top list; returns the new list and the 1-based rank (null if it fell off). */
export function insertScore(list: HighScore[], s: HighScore, n = TOP_N): { list: HighScore[]; rank: number | null } {
  const next = [...list, s].sort((a, b) => b.score - a.score || a.at - b.at).slice(0, n);
  const i = next.indexOf(s);
  return { list: next, rank: i >= 0 ? i + 1 : null };
}

/** Pure: update one singer's stats with a performance. */
export function bumpSinger(prev: Singer | undefined, name: string, songId: string, title: string, score: number, at: number): Singer {
  const best = (prev?.best ?? []).filter((b) => b.songId !== songId || b.score > score);
  if (!best.some((b) => b.songId === songId)) best.push({ songId, title, score });
  best.sort((a, b) => b.score - a.score);
  return { name: name.trim(), songs: (prev?.songs ?? 0) + 1, lastAt: at, best: best.slice(0, BEST_TITLES) };
}

let loading: Promise<void> | null = null;

function sanitizeScores(v: unknown): Record<string, HighScore[]> {
  if (!v || typeof v !== "object") return {};
  const out: Record<string, HighScore[]> = {};
  for (const [k, list] of Object.entries(v as Record<string, unknown>)) {
    if (!Array.isArray(list)) continue;
    out[k] = list
      .filter((x): x is HighScore => !!x && typeof x.name === "string" && typeof x.score === "number")
      .map((x) => ({ name: x.name, score: x.score, difficulty: x.difficulty ?? "easy", at: x.at ?? 0 }))
      .slice(0, TOP_N);
  }
  return out;
}

function sanitizeSingers(v: unknown): Record<string, Singer> {
  if (!v || typeof v !== "object") return {};
  const out: Record<string, Singer> = {};
  for (const [k, s] of Object.entries(v as Record<string, Partial<Singer>>)) {
    if (!s || typeof s.name !== "string") continue;
    out[k] = { name: s.name, songs: s.songs ?? 0, lastAt: s.lastAt ?? 0, best: Array.isArray(s.best) ? s.best : [] };
  }
  return out;
}

export const useScores = create<ScoresState>((set, get) => ({
  loaded: false,
  bySong: {},
  singers: {},
  load() {
    if (get().loaded) return Promise.resolve();
    if (!loading) {
      loading = Promise.all([
        platform.getSetting<unknown>("highScores", {}).catch(() => ({})),
        platform.getSetting<unknown>("singers", {}).catch(() => ({})),
      ]).then(([hs, sg]) => {
        // keep anything recorded while loading
        set((s) => ({
          bySong: { ...sanitizeScores(hs), ...s.bySong },
          singers: { ...sanitizeSingers(sg), ...s.singers },
          loaded: true,
        }));
      });
    }
    return loading;
  },
  async record(entry, players, results) {
    await get().load();
    if (isPracticeResult(results)) return players.map(() => null);
    const at = Date.now();
    let list = get().bySong[entry.id] ?? [];
    const prevBest = list[0]?.score;
    const singers = { ...get().singers };
    const outcomes: (ScoreOutcome | null)[] = [];
    const pending: { i: number; hs: HighScore }[] = [];
    players.forEach((p, i) => {
      const score = Math.round(results[i]?.total ?? 0);
      const name = p.name.trim() || `Singer ${i + 1}`;
      if (score <= 0) {
        outcomes.push(null); // nobody sang: keep the board clean
        return;
      }
      const hs: HighScore = { name, score, difficulty: p.difficulty, at };
      const r = insertScore(list, hs);
      list = r.list;
      pending.push({ i, hs });
      singers[nameKey(name)] = bumpSinger(singers[nameKey(name)], name, entry.id, entry.song.header.title, score, at);
      outcomes.push({ name, score, rank: null, newBest: false, previousBest: prevBest });
    });
    // ranks after everyone of this run is in (a duel's loser can be pushed down by the winner)
    for (const { i, hs } of pending) {
      const idx = list.indexOf(hs);
      const o = outcomes[i]!;
      o.rank = idx >= 0 ? idx + 1 : null;
      o.newBest = o.rank === 1 && (prevBest === undefined || hs.score > prevBest);
    }
    const bySong = { ...get().bySong, [entry.id]: list };
    set({ bySong, singers });
    await Promise.all([
      platform.setSetting("highScores", bySong).catch(() => undefined),
      platform.setSetting("singers", singers).catch(() => undefined),
    ]);
    return outcomes;
  },
  forgetSinger(name) {
    const singers = { ...get().singers };
    delete singers[nameKey(name)];
    set({ singers });
    void platform.setSetting("singers", singers).catch(() => undefined);
  },
  clearSong(songId) {
    const bySong = { ...get().bySong };
    delete bySong[songId];
    set({ bySong });
    void platform.setSetting("highScores", bySong).catch(() => undefined);
  },
}));

/** Load scores on first use. */
export function useScoresLoaded(): boolean {
  const loaded = useScores((s) => s.loaded);
  useEffect(() => {
    if (!loaded) void useScores.getState().load();
  }, [loaded]);
  return loaded;
}

const EMPTY: HighScore[] = [];
/** Top 5 for a song (reactive). */
export function useSongScores(songId: string | undefined): HighScore[] {
  useScoresLoaded();
  return useScores((s) => (songId ? s.bySong[songId] : undefined) ?? EMPTY);
}

/** Singers, most recent first. */
export function sortedSingers(singers: Record<string, Singer>): Singer[] {
  return Object.values(singers).sort((a, b) => b.lastAt - a.lastAt || b.songs - a.songs);
}

/** 0..5 stars in half steps, same scale as the results screen (10000 = 5 stars). */
export function starsFor(score: number): number {
  return Math.max(0, Math.min(5, Math.round((score / 10000) * 5 * 2) / 2));
}

/** The latest finished run, for the results screen's high-score banner. */
export interface LastRun {
  results: ScoreState[];
  practice: boolean;
  /** undefined while being recorded */
  outcomes?: (ScoreOutcome | null)[];
}
export const useLastRun = create<{ run?: LastRun }>(() => ({}));

/** Record a finished run (skips practice) and publish the outcome for the results screen. */
export function recordRun(entry: SongEntry, players: PlayerSetup[], results: ScoreState[], practice: boolean): Promise<void> {
  const isPractice = practice || isPracticeResult(results);
  useLastRun.setState({ run: { results, practice: isPractice, outcomes: isPractice ? players.map(() => null) : undefined } });
  if (isPractice) return Promise.resolve();
  return useScores
    .getState()
    .record(entry, players, results)
    .then((outcomes) => {
      if (useLastRun.getState().run?.results === results) useLastRun.setState({ run: { results, practice: false, outcomes } });
    })
    .catch(() => undefined);
}
