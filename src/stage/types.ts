/**
 * W5 stage contracts. `PlayerSetup` is part of the screens contract (docs/contracts.md).
 */
import type { Difficulty, ScoreState } from "../score/types";
import type { SongEntry } from "../chart/types";

export interface PlayerSetup {
  name: string;
  /** CSS color, e.g. "#FF3D8B" (P1) / "#3DE0FF" (P2) */
  color: string;
  difficulty: Difficulty;
  micDeviceId?: string;
  /** device channel: 0 = left/mono, 1 = right */
  channel?: number;
  /** which chart track this player sings (0 = P1, 1 = P2). Same index for 2 players = duel. */
  trackIndex: number;
}

/**
 * Optional extras the SingScreen attaches to each ScoreState it hands to onFinish
 * (as `result.stage`). ResultsScreen shows them when present. Backward compatible:
 * plain ScoreState objects work too.
 */
export interface StageStats {
  goldenHit: number; // golden notes with >= 50% credit
  goldenTotal: number;
  notesHitPct: number; // 0..1 time-weighted note credit
  /** true when the run used practice mode (looping / slow-down): show, but do not save to highscores */
  practice?: boolean;
}
export type StageResult = ScoreState & { stage?: StageStats };

export interface SingScreenProps {
  entry: SongEntry;
  players: PlayerSetup[];
  onFinish(results: ScoreState[]): void;
  onQuit(): void;
  /** use a simulated singer instead of real mics (also enabled by `?demo` in the URL) */
  demo?: boolean;
  /**
   * Start in practice mode: guide vocal forced on, L loops the current line, S cycles speed
   * 100% / 75% / 50%. Scores are shown but every result is marked `stage.practice = true`
   * (the shell should not save them). Players can also enter practice in-game via the pause menu
   * ("Practice this line"), which marks the results the same way.
   */
  practice?: boolean;
}

export interface ResultsScreenProps {
  entry: SongEntry;
  players: PlayerSetup[];
  results: ScoreState[];
  onContinue(): void;
}
