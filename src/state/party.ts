import { create } from "zustand";
import { persist, createJSONStorage } from "zustand/middleware";
import type { Difficulty, ScoreState } from "../score/types";
import type { SongEntry } from "../chart/types";
import type { PlayerSetup } from "../ui/deps";
import {
  DEFAULT_OPTIONS,
  TEAMS,
  TEAM_IDS,
  blindLines,
  blindPoints,
  buildTurns,
  hashString,
  raceWinner,
  rulesFor,
  shuffleTeams,
  splitTeams,
  teamScores,
  usesTeams,
  type ModeOptions,
  type PartyMode,
  type RoundRules,
  type TeamId,
} from "../party/logic";
import { t as tr } from "../i18n";

export type { PartyMode, ModeOptions, RoundRules, TeamId };

export const PLAYER_COLORS = ["#FF3D8B", "#3DE0FF", "#FFC53D", "#7CF0A9", "#A98BFF", "#FF8A3D"];

export type SingMode = "solo" | "duel" | "duet";

export interface PartyPlayer {
  id: string;
  name: string;
  color: string;
  difficulty: Difficulty;
  micDeviceId?: string;
  channel: number;
}

export interface QueueItem {
  id: string;
  songId: string;
  mode: SingMode;
  playerIds: string[];
  /** party rules frozen when the song starts (absent = classic) */
  rules?: RoundRules;
  /** guest who asked for it from their phone (src/ui/guests) */
  requestedBy?: string;
  guestId?: string;
}

/** Extra fields for a queued song (guest requests). */
export type QueueMeta = Pick<QueueItem, "requestedBy" | "guestId">;

export interface PerfRecord {
  playerId: string;
  name: string;
  color: string;
  total: number;
  maxCombo: number;
  bestLine?: { text: string; perfection: number };
  /** team in Pass the Mic rounds */
  team?: TeamId;
  /** raw stage score before party bonuses (blind multiplier) */
  raw?: number;
}

export interface HistoryItem {
  id: string;
  songId: string;
  title: string;
  artist: string;
  at: number;
  perfs: PerfRecord[];
  mode?: PartyMode;
  /** team totals for team rounds */
  teams?: Record<TeamId, number>;
  /** First to N: who reached the target (absent = nobody made it) */
  winner?: { name: string; color: string; team?: TeamId };
  target?: number;
  /** blind rounds: multiplier that was applied to hidden lines */
  blindBonus?: number;
}

export interface LeaderRow {
  playerId: string;
  name: string;
  color: string;
  total: number;
  songs: number;
  best: number;
  bestSong?: string;
  bestLine?: { text: string; perfection: number; song: string };
}

interface PartyState {
  players: PartyPlayer[];
  queue: QueueItem[];
  current?: QueueItem;
  history: HistoryItem[];
  /** tonight's game mode (persisted) */
  mode: PartyMode;
  opts: ModeOptions;
  /** explicit team picks; unassigned singers are balanced automatically */
  teamOf: Record<string, TeamId>;
  setMode(m: PartyMode): void;
  setOpts(patch: Partial<ModeOptions>): void;
  setTeam(playerId: string, team: TeamId): void;
  shuffleTeams(): void;
  /** put a song at the head of the queue (song wheel) */
  enqueueFront(songId: string, mode?: SingMode, playerIds?: string[]): void;
  addPlayer(p?: Partial<PartyPlayer>): PartyPlayer;
  updatePlayer(id: string, patch: Partial<PartyPlayer>): void;
  removePlayer(id: string): void;
  enqueue(songId: string, mode?: SingMode, playerIds?: string[], meta?: QueueMeta): void;
  updateItem(id: string, patch: Partial<QueueItem>): void;
  move(id: string, delta: number): void;
  dequeue(id: string): void;
  /** take the head of the queue as current */
  startNext(): QueueItem | undefined;
  record(entry: SongEntry, players: PlayerSetup[], results: ScoreState[]): void;
  finishCurrent(): void;
  newNight(): void;
}

const uid = () => Math.random().toString(36).slice(2, 10);

function neededPlayers(mode: SingMode) {
  return mode === "solo" ? 1 : 2;
}

export const useParty = create<PartyState>()(
  persist(
    (set, get) => ({
      players: [],
      queue: [],
      current: undefined,
      history: [],
      mode: "classic",
      opts: { ...DEFAULT_OPTIONS },
      teamOf: {},
      setMode: (mode) => set({ mode }),
      setOpts: (patch) => set((s) => ({ opts: { ...s.opts, ...patch } })),
      setTeam: (playerId, team) =>
        set((s) => {
          // freeze the lineup everyone sees now, so moving one singer never reshuffles the others
          const now = splitTeams(
            s.players.map((p) => p.id),
            s.teamOf,
          );
          const teamOf: Record<string, TeamId> = {};
          for (const t of TEAM_IDS) for (const id of now[t]) teamOf[id] = t;
          return { teamOf: { ...teamOf, [playerId]: team } };
        }),
      shuffleTeams: () => set((s) => ({ teamOf: shuffleTeams(s.players.map((p) => p.id)) })),
      enqueueFront(songId, mode = "solo", playerIds) {
        const s = get();
        const ids = playerIds ?? rotation(s, neededPlayers(mode));
        set({ queue: [{ id: uid(), songId, mode, playerIds: ids }, ...s.queue] });
      },
      addPlayer(p = {}) {
        const players = get().players;
        const used = new Set(players.map((x) => x.color));
        const color = p.color ?? PLAYER_COLORS.find((c) => !used.has(c)) ?? PLAYER_COLORS[players.length % PLAYER_COLORS.length];
        const np: PartyPlayer = {
          id: uid(),
          name: p.name ?? `Singer ${players.length + 1}`,
          color,
          difficulty: p.difficulty ?? "easy",
          micDeviceId: p.micDeviceId,
          channel: p.channel ?? 0,
        };
        set({ players: [...players, np] });
        return np;
      },
      updatePlayer: (id, patch) => set((s) => ({ players: s.players.map((p) => (p.id === id ? { ...p, ...patch } : p)) })),
      removePlayer: (id) =>
        set((s) => ({
          teamOf: Object.fromEntries(Object.entries(s.teamOf).filter(([k]) => k !== id)),
          players: s.players.filter((p) => p.id !== id),
          queue: s.queue.map((q) => ({ ...q, playerIds: q.playerIds.filter((x) => x !== id) })),
        })),
      enqueue(songId, mode = "solo", playerIds, meta) {
        const s = get();
        const ids = playerIds ?? rotation(s, neededPlayers(mode));
        set({ queue: [...s.queue, { id: uid(), songId, mode, playerIds: ids, ...(meta ?? {}) }] });
      },
      updateItem: (id, patch) => set((s) => ({ queue: s.queue.map((q) => (q.id === id ? { ...q, ...patch } : q)) })),
      move(id, delta) {
        const q = get().queue.slice();
        const i = q.findIndex((x) => x.id === id);
        const j = i + delta;
        if (i < 0 || j < 0 || j >= q.length) return;
        [q[i], q[j]] = [q[j], q[i]];
        set({ queue: q });
      },
      dequeue: (id) => set((s) => ({ queue: s.queue.filter((q) => q.id !== id) })),
      startNext() {
        const [head, ...rest] = get().queue;
        if (!head) return undefined;
        const s = get();
        const rules = rulesFor(s.mode, s.opts, s.players.map((p) => p.id), s.teamOf, hashString(head.id + ":" + s.history.length));
        const current = { ...head, rules };
        set({ current, queue: rest });
        return current;
      },
      record(entry, players, results) {
        const s = get();
        const rules = s.current?.rules;
        const at = Date.now();
        const base = { id: uid(), songId: entry.id, title: entry.song.header.title, artist: entry.song.header.artist, at, mode: rules?.mode ?? ("classic" as PartyMode) };
        if (rules && usesTeams(rules)) {
          set({ history: [...s.history, teamRecord(base, entry, players, results, rules, s.players)] });
          return;
        }
        const perfs: PerfRecord[] = players.map((pl, i) => {
          const r = results[i];
          const partyPlayer = s.current?.playerIds[i] ? s.players.find((p) => p.id === s.current!.playerIds[i]) : undefined;
          return {
            playerId: partyPlayer?.id ?? pl.name,
            name: pl.name,
            color: pl.color,
            total: Math.round(r?.total ?? 0),
            maxCombo: r?.maxCombo ?? 0,
            bestLine: bestLineOf(entry, pl.trackIndex, r),
          };
        });
        const item: HistoryItem = { ...base, perfs };
        if (rules?.blind) {
          const track = entry.song.tracks[players[0]?.trackIndex ?? 0] ?? entry.song.tracks[0];
          const blind = blindLines(track?.lines.length ?? 0, rules.blind.scope, rules.blind.seed);
          item.blindBonus = rules.blind.bonus;
          perfs.forEach((p, i) => {
            p.raw = p.total;
            p.total = blindPoints({ total: p.total, lines: results[i]?.lines ?? [] }, blind, rules.blind!.bonus);
          });
        }
        if (rules?.target) {
          item.target = rules.target;
          const w = raceWinner(perfs.map((p) => ({ id: p.playerId, name: p.name, color: p.color, score: p.total })), rules.target);
          if (w) item.winner = { name: w.name, color: w.color };
        }
        set({ history: [...s.history, item] });
      },
      finishCurrent: () => set({ current: undefined }),
      newNight: () => set({ queue: [], history: [], current: undefined }),
    }),
    {
      name: "karaokey:party",
      storage: createJSONStorage(() => localStorage),
      partialize: (s) => ({
        players: s.players,
        queue: s.queue,
        history: s.history,
        current: s.current,
        mode: s.mode,
        opts: s.opts,
        teamOf: s.teamOf,
      }),
      // older saves have no mode/opts: fill in defaults
      merge: (persisted, cur) => {
        const p = (persisted ?? {}) as Partial<PartyState>;
        return { ...cur, ...p, opts: { ...DEFAULT_OPTIONS, ...(p.opts ?? {}) }, mode: p.mode ?? "classic", teamOf: p.teamOf ?? {} };
      },
    },
  ),
);

/** players who sang least recently come first */
export function rotation(s: { players: PartyPlayer[]; queue: QueueItem[]; history: HistoryItem[] }, n: number): string[] {
  const lastSang = new Map<string, number>();
  s.players.forEach((p) => lastSang.set(p.id, -1));
  let t = 0;
  for (const h of s.history) for (const p of h.perfs) lastSang.set(p.playerId, t++);
  for (const q of s.queue) for (const id of q.playerIds) lastSang.set(id, t++);
  return [...s.players]
    .sort((a, b) => (lastSang.get(a.id) ?? -1) - (lastSang.get(b.id) ?? -1))
    .slice(0, n)
    .map((p) => p.id);
}

function bestLineOf(entry: SongEntry, trackIndex: number, r?: ScoreState) {
  if (!r?.lines?.length) return undefined;
  const track = entry.song.tracks[trackIndex] ?? entry.song.tracks[0];
  let best = r.lines[0];
  for (const l of r.lines) if (l.perfection > best.perfection || (l.perfection === best.perfection && l.score > best.score)) best = l;
  const line = track?.lines[best.lineIndex];
  if (!line) return undefined;
  const text = line.notes
    .map((n) => n.text.replace(/~/g, ""))
    .join("")
    .trim();
  return text ? { text, perfection: best.perfection } : undefined;
}

export function leaderboard(history: HistoryItem[]): LeaderRow[] {
  const rows = new Map<string, LeaderRow>();
  for (const h of history) {
    for (const p of h.perfs) {
      const key = p.playerId;
      const row = rows.get(key) ?? { playerId: key, name: p.name, color: p.color, total: 0, songs: 0, best: 0 };
      row.name = p.name;
      row.color = p.color;
      row.total += p.total;
      row.songs += 1;
      if (p.total > row.best) {
        row.best = p.total;
        row.bestSong = h.title;
      }
      if (p.bestLine && (!row.bestLine || p.bestLine.perfection > row.bestLine.perfection)) {
        row.bestLine = { ...p.bestLine, song: h.title };
      }
      rows.set(key, row);
    }
  }
  return [...rows.values()].sort((a, b) => b.total - a.total);
}

/** Rules a queue item will be sung with: frozen ones once started, else tonight's current mode. */
export function rulesOf(item: QueueItem): RoundRules {
  if (item.rules) return item.rules;
  const s = useParty.getState();
  return rulesFor(s.mode, s.opts, s.players.map((p) => p.id), s.teamOf, 0);
}

/** One mic shared by both teams: a neutral violet so neither team "owns" the lane. */
export const SHARED_MIC_COLOR = "#A98BFF";
const DIFF_ORDER: Difficulty[] = ["easy", "normal", "hard"];

export function playerSetupsFor(item: QueueItem, players: PartyPlayer[], rules: RoundRules = rulesOf(item)): PlayerSetup[] {
  if (usesTeams(rules) && rules.teams) return teamSetups(rules, players);
  return item.playerIds
    .map((id) => players.find((p) => p.id === id))
    .filter((p): p is PartyPlayer => !!p)
    .slice(0, neededPlayers(item.mode))
    .map((p, i) => ({
      name: p.name,
      color: p.color,
      difficulty: p.difficulty,
      micDeviceId: p.micDeviceId,
      channel: p.channel,
      trackIndex: item.mode === "duet" ? i : 0,
    }));
}

/** Pass the Mic mic setups: 1 shared mic, or one mic per team (both on the lead track = duel). */
export function teamSetups(rules: RoundRules, players: PartyPlayer[]): PlayerSetup[] {
  const teams = rules.teams!;
  const find = (id: string) => players.find((p) => p.id === id);
  const easiest = (ids: string[]) =>
    ids
      .map((id) => find(id)?.difficulty ?? "easy")
      .reduce<Difficulty>((a, d) => (DIFF_ORDER.indexOf(d) < DIFF_ORDER.indexOf(a) ? d : a), "hard");
  if (rules.mics === 2) {
    return TEAM_IDS.filter((t) => teams[t].length).map((t, i) => {
      const lead = find(teams[t][0]);
      return {
        name: TEAMS[t].name,
        color: TEAMS[t].color,
        difficulty: easiest(teams[t]),
        micDeviceId: lead?.micDeviceId,
        channel: lead?.channel ?? i,
        trackIndex: 0,
      };
    });
  }
  const all = [...teams.A, ...teams.B];
  const lead = find(all[0]);
  return [{ name: tr("party.passTheMic"), color: SHARED_MIC_COLOR, difficulty: all.length ? easiest(all) : "easy", micDeviceId: lead?.micDeviceId, channel: lead?.channel ?? 0, trackIndex: 0 }];
}

/** History entry for a team round: per-singer shares of each mic's score, plus team totals. */
function teamRecord(
  base: Omit<HistoryItem, "perfs">,
  entry: SongEntry,
  players: PlayerSetup[],
  results: ScoreState[],
  rules: RoundRules,
  roster: PartyPlayer[],
): HistoryItem {
  const teams = rules.teams!;
  const track = entry.song.tracks[players[0]?.trackIndex ?? 0] ?? entry.song.tracks[0];
  const turns = buildTurns(track?.lines ?? [], teams, rules.linesPerTurn, rules.mics);
  const res = results.map((r) => ({ total: r?.total ?? 0, lines: r?.lines ?? [] }));
  const { perPlayer, team } = teamScores(res, turns, teams);
  const perfs: PerfRecord[] = [];
  for (const t of TEAM_IDS) {
    for (const id of teams[t]) {
      if (!perPlayer.has(id)) continue; // never got the mic this song
      const p = roster.find((x) => x.id === id);
      const mic = rules.mics === 2 && t === "B" && teams.A.length ? 1 : 0;
      perfs.push({
        playerId: id,
        name: p?.name ?? tr("party.singer"),
        color: p?.color ?? TEAMS[t].color,
        total: perPlayer.get(id) ?? 0,
        maxCombo: results[mic]?.maxCombo ?? 0,
        team: t,
      });
    }
  }
  const item: HistoryItem = { ...base, perfs, teams: team };
  if (rules.target) {
    item.target = rules.target;
    const w = raceWinner(
      TEAM_IDS.map((t) => ({ id: t, name: TEAMS[t].name, color: TEAMS[t].color, score: team[t] })),
      rules.target,
    );
    if (w) item.winner = { name: w.name, color: w.color, team: w.id as TeamId };
  }
  return item;
}
