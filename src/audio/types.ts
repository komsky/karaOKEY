/**
 * CONTRACT 3: audio engine + pitch stream. Owned by W3 (audio). Others import only.
 */

/** One pitch analysis frame from a singer's mic. */
export interface PitchFrame {
  /** SONG time in seconds this frame represents, already corrected for mic latency */
  t: number;
  /** detected fundamental in Hz, or 0 when unvoiced / below gate */
  hz: number;
  /** MIDI (float, 69 = A4) or NaN when unvoiced */
  midi: number;
  /** pitchy clarity 0..1 */
  clarity: number;
  /** RMS in dBFS */
  db: number;
}

export interface MicDevice {
  deviceId: string;
  label: string;
}

export interface Mixer {
  backing: number; // 0..1
  guide: number; // 0..1 vocal guide volume
  monitor: number; // 0..1 mic monitor
}

/** Playback of one song: backing (instrumental or full mix) + optional vocal guide on one clock. */
export interface Player {
  load(src: { audio?: string | ArrayBuffer; instrumental?: string | ArrayBuffer; vocals?: string | ArrayBuffer }): Promise<void>;
  play(fromSec?: number): void;
  pause(): void;
  seek(sec: number): void;
  /** playback rate (editor slow-down) 0.5..1 */
  setRate(rate: number): void;
  /** current SONG time in seconds as heard by the user (output latency compensated). Call every frame. */
  now(): number;
  readonly duration: number;
  readonly playing: boolean;
  setMixer(m: Partial<Mixer>): void;
  onEnded(cb: () => void): () => void;
  dispose(): void;
  /**
   * OPTIONAL (added M1, backward compatible). Prepare a pitch-preserving (time-stretched) version of
   * the song for `rate` (0.25..1) in the background. Resolves true when `setRate(rate)` will play it
   * at the original pitch, false when stretching failed / is unsupported (setRate then resamples,
   * which lowers the key). `onProgress` gets 0..1. Calling setRate(rate) without preparing first
   * still works: it resamples immediately and swaps to the stretched version once it is ready.
   */
  prepareRate?(rate: number, onProgress?: (p: number) => void): Promise<boolean>;
  /** OPTIONAL: true when playback at `rate` keeps the original pitch right now (rate 1, or prepared). */
  preservesPitch?(rate: number): boolean;
  /** OPTIONAL: analyser on the backing track (pre-volume) for visuals; null when unavailable. */
  analyser?(): AnalyserNode | null;
}

/** A live mic input for one singer. */
export interface MicInput {
  readonly deviceId: string;
  /** channel of the device to use: 0 = left/mono, 1 = right (stereo interface split) */
  readonly channel: number;
  /** subscribe to pitch frames (~86/s at 48k/512 hop) */
  onFrame(cb: (f: PitchFrame) => void): () => void;
  /** latency in ms subtracted from frame time; persisted per device by the engine */
  latencyMs: number;
  stop(): void;
}

export interface AudioEngine {
  readonly ctx: AudioContext;
  createPlayer(): Player;
  listMics(): Promise<MicDevice[]>;
  /** opens the mic with all browser DSP disabled; songClock maps ctx time -> song time */
  openMic(opts: { deviceId?: string; channel?: number; songClock: () => number }): Promise<MicInput>;
  /** play beeps, record, return measured round-trip latency in ms (or null if not detected) */
  calibrateLatency(deviceId?: string): Promise<number | null>;
}
