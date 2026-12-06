/**
 * "Sing along on phones", host side: turns the live sing screen (app-wide stage observer, party or quick
 * sing) into the guest-server stream phones render (public/guest.html, "Sing along" view).
 *
 * - `sing-song` once per song: title/artist/songId (phones take the cover from the published snapshot),
 *   the singers, and every line of the sung tracks with syllable timing (compact arrays, see `SingLine`).
 * - `sing-pos` at most every `heartbeatMs` (default 500 ms) while playing, and at once on play / pause /
 *   seek / rate change. The server stamps it with its clock; phones sync to that clock and interpolate.
 * - `sing-end` when the sing screen closes or the host turns "Lyrics on phones" off.
 */
import type { SongEntry, NoteKind } from "../../chart/types";
import type { PlayerSetup } from "../../stage/types";
import type { StageLive, StageObserver } from "../../stage/observer";
import type { SingAlongMessage, SingLine } from "../../platform";

const r3 = (x: number) => Math.round(x * 1000) / 1000;
const kindCode = (k: NoteKind) => (k === "golden" || k === "rapGolden" ? 1 : k === "freestyle" || k === "rap" ? 2 : 0);
/** seconds the song clock may drift from the last report before phones get a fresh position */
export const SING_JUMP_SEC = 0.25;

/** The `sing-song` message for a song screen (`key` identifies this run of the song). */
export function singSongMessage(key: string, entry: SongEntry, players: PlayerSetup[]): Extract<SingAlongMessage, { type: "sing-song" }> {
  const n = entry.song.tracks.length;
  const clampTi = (ti: number) => Math.max(0, Math.min(n - 1, ti | 0));
  const order: number[] = [];
  for (const p of players) {
    const ti = clampTi(p.trackIndex);
    if (!order.includes(ti)) order.push(ti);
  }
  if (!order.length) order.push(0);
  const tracks: SingLine[][] = order.map((ti) =>
    (entry.song.tracks[ti]?.lines ?? []).map((l): SingLine => [r3(l.start), r3(l.end), l.notes.map((nt) => [r3(nt.start), r3(nt.duration), nt.text.replace(/~/g, ""), kindCode(nt.kind)])]),
  );
  return {
    type: "sing-song",
    key,
    songId: entry.id,
    title: entry.song.header.title,
    artist: entry.song.header.artist,
    tracks,
    players: players.map((p) => ({ name: p.name, color: p.color, track: Math.max(0, order.indexOf(clampTi(p.trackIndex))) })),
  };
}

export interface SingCaster extends Required<StageObserver> {
  /** "Lyrics on phones": off sends `sing-end`, on (re)sends the current song and position */
  setEnabled(on: boolean): void;
  /** the song being streamed (diagnostics / tests) */
  readonly key: string | null;
}

interface Last {
  pos: number;
  playing: boolean;
  rate: number;
  phase: string;
  /** host wall clock (ms) when `pos` was true */
  at: number;
}

export function createSingCaster(o: { send(msg: SingAlongMessage): void; now?: () => number; heartbeatMs?: number; enabled?: boolean }): SingCaster {
  const now = o.now ?? (() => performance.now());
  const beat = o.heartbeatMs ?? 500;
  let enabled = o.enabled ?? true;
  let session = 0;
  let song: Extract<SingAlongMessage, { type: "sing-song" }> | null = null;
  let last: Last | null = null;
  let sentAt = -Infinity;
  let scores: number[] = [];

  const predicted = (t: number) => (last ? last.pos + (last.playing ? ((t - last.at) / 1000) * last.rate : 0) : NaN);
  const sendPos = (l: Last) => {
    if (!song || !enabled) return;
    sentAt = l.at;
    o.send({ type: "sing-pos", key: song.key, pos: r3(l.pos), playing: l.playing, rate: l.rate, phase: l.phase, scores });
  };

  return {
    get key() {
      return song?.key ?? null;
    },
    start(id, entry, players) {
      session = id;
      song = singSongMessage(`${entry.id}#${id}`, entry, players);
      last = null;
      scores = players.map(() => 0);
      sentAt = -Infinity;
      if (enabled) o.send(song);
    },
    update(id, s: StageLive) {
      if (id !== session || !song) return;
      const t = now();
      if (s.results) scores = s.results.map((r) => Math.round(r.total ?? 0));
      const playing = s.phase === "playing" || s.phase === "countdown";
      const cur: Last = { pos: s.time, playing, rate: s.rate || 1, phase: s.phase, at: t };
      const jump = !last || playing !== last.playing || cur.rate !== last.rate || s.phase !== last.phase || Math.abs(s.time - predicted(t)) > SING_JUMP_SEC;
      last = cur;
      if (jump || t - sentAt >= beat) sendPos(cur);
    },
    end(id) {
      if (id !== session) return;
      const key = song?.key;
      session = 0;
      song = null;
      last = null;
      if (enabled && key) o.send({ type: "sing-end", key });
    },
    setEnabled(on) {
      if (on === enabled) return;
      enabled = on;
      if (!song) return;
      if (!on) return o.send({ type: "sing-end", key: song.key });
      o.send(song);
      if (last) {
        const t = now();
        sendPos({ ...last, pos: predicted(t), at: t });
      }
    },
  };
}
