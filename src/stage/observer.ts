/**
 * App-wide observers of the live sing screen (whatever route started it: party or quick sing), e.g. the
 * guest server's "sing along on phones". Tiny on purpose: the main bundle imports it without pulling in
 * the stage chunk. The engine reports a song start, live updates (~5/s while playing, plus every phase
 * change: countdown / pause / resume / outro) and the end (screen closed). Replays are not reported.
 */
import type { SongEntry } from "../chart/types";
import type { ScoreState } from "../score/types";
import type { PlayerSetup } from "./types";

export interface StageLive {
  /** song time in seconds (negative during the countdown) */
  time: number;
  /** engine phase: loading | countdown | playing | paused | outro | done */
  phase: string;
  /** playback rate (practice slow-down), 1 = normal */
  rate: number;
  /** `results[i]` belongs to `players[i]` (only on progress ticks) */
  results?: ScoreState[];
}

export interface StageObserver {
  start?(session: number, entry: SongEntry, players: PlayerSetup[]): void;
  update?(session: number, s: StageLive): void;
  end?(session: number): void;
}

const observers = new Set<StageObserver>();
let seq = 0;

export function observeStage(o: StageObserver): () => void {
  observers.add(o);
  return () => observers.delete(o);
}

export const hasStageObservers = () => observers.size > 0;

function each(f: (o: StageObserver) => void) {
  for (const o of observers) {
    try {
      f(o);
    } catch (e) {
      console.warn(e);
    }
  }
}

/** engine: a live song screen opened. Returns its session id. */
export function stageStarted(entry: SongEntry, players: PlayerSetup[]): number {
  const id = ++seq;
  each((o) => o.start?.(id, entry, players));
  return id;
}
export function stageUpdate(session: number, s: StageLive) {
  if (session) each((o) => o.update?.(session, s));
}
export function stageEnded(session: number) {
  if (session) each((o) => o.end?.(session));
}
