import { create } from "zustand";
import { persist, createJSONStorage } from "zustand/middleware";
import type { Difficulty, ScoreState } from "../score/types";
import type { SongEntry } from "../chart/types";
import type { PlayerSetup } from "../ui/deps";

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
}

export interface PerfRecord {
  playerId: string;
  name: string;
  color: string;
  total: number;
  maxCombo: number;
  bestLine?: { text: string; perfection: number };
}

export interface HistoryItem {
  id: string;
  songId: string;
  title: string;
  artist: string;
  at: number;
  perfs: PerfRecord[];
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
  addPlayer(p?: Partial<PartyPlayer>): PartyPlayer;
  updatePlayer(id: string, patch: Partial<PartyPlayer>): void;
  removePlayer(id: string): void;
  enqueue(songId: string, mode?: SingMode, playerIds?: string[]): void;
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
          players: s.players.filter((p) => p.id !== id),
          queue: s.queue.map((q) => ({ ...q, playerIds: q.playerIds.filter((x) => x !== id) })),
        })),
      enqueue(songId, mode = "solo", playerIds) {
        const s = get();
        const ids = playerIds ?? rotation(s, neededPlayers(mode));
        set({ queue: [...s.queue, { id: uid(), songId, mode, playerIds: ids }] });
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
        set({ current: head, queue: rest });
        return head;
      },
      record(entry, players, results) {
        const s = get();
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
        set({
          history: [
            ...s.history,
            { id: uid(), songId: entry.id, title: entry.song.header.title, artist: entry.song.header.artist, at: Date.now(), perfs },
          ],
        });
      },
      finishCurrent: () => set({ current: undefined }),
      newNight: () => set({ queue: [], history: [], current: undefined }),
    }),
    {
      name: "karaokey:party",
      storage: createJSONStorage(() => localStorage),
      partialize: (s) => ({ players: s.players, queue: s.queue, history: s.history, current: s.current }),
    },
  ),
);

/** players who sang least recently come first */
function rotation(s: { players: PartyPlayer[]; queue: QueueItem[]; history: HistoryItem[] }, n: number): string[] {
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

export function playerSetupsFor(item: QueueItem, players: PartyPlayer[]): PlayerSetup[] {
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
