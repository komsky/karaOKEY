/**
 * Persisted audio preferences (voice monitor + effects, auto-gain, auto-delay, smart guide).
 * Stored in localStorage like the per-mic latency, so the engine can read them synchronously
 * (works in the browser and the desktop webview). Subscribe to react to changes made elsewhere
 * (Settings screen, pause menu).
 */

export type ReverbPreset = "off" | "room" | "hall" | "stadium";
export const REVERB_PRESETS: ReverbPreset[] = ["off", "room", "hall", "stadium"];

/** "auto" = on for players singing on Easy */
export type SmartGuideMode = "auto" | "on" | "off";

export interface AudioPrefs {
  /** mic monitor volume 0..1 (0 = off: hear yourself through headphones / the mic's direct monitoring) */
  monitor: number;
  /** tempo-synced echo on the monitor */
  echo: boolean;
  /** echo follows the song BPM (else a fixed 320 ms) */
  echoSync: boolean;
  reverb: ReverbPreset;
  /** "Studio" voice: high-pass + gentle compressor + presence lift */
  studio: boolean;
  /** apply the voice effects to the saved mix recording (the raw voice file is always dry) */
  fxInMix: boolean;
  /** digital input gain before pitch detection for quiet mics (never changes the recording) */
  autoGain: boolean;
  /** estimate the mic delay from the singing during the first ~30 s of each song */
  autoDelay: boolean;
  smartGuide: SmartGuideMode;
}

export const DEFAULT_AUDIO_PREFS: AudioPrefs = {
  monitor: 0,
  echo: false,
  echoSync: true,
  reverb: "off",
  studio: false,
  fxInMix: true,
  autoGain: true,
  autoDelay: true,
  smartGuide: "auto",
};

const KEY = "karaokey.audioPrefs";
const listeners = new Set<(p: AudioPrefs) => void>();
let cache: AudioPrefs | null = null;

function sanitize(raw: unknown): AudioPrefs {
  const o = (raw && typeof raw === "object" ? raw : {}) as Partial<Record<keyof AudioPrefs, unknown>>;
  const d = DEFAULT_AUDIO_PREFS;
  const bool = (v: unknown, def: boolean) => (typeof v === "boolean" ? v : def);
  const mon = typeof o.monitor === "number" && Number.isFinite(o.monitor) ? Math.max(0, Math.min(1, o.monitor)) : d.monitor;
  return {
    monitor: mon,
    echo: bool(o.echo, d.echo),
    echoSync: bool(o.echoSync, d.echoSync),
    reverb: REVERB_PRESETS.includes(o.reverb as ReverbPreset) ? (o.reverb as ReverbPreset) : d.reverb,
    studio: bool(o.studio, d.studio),
    fxInMix: bool(o.fxInMix, d.fxInMix),
    autoGain: bool(o.autoGain, d.autoGain),
    autoDelay: bool(o.autoDelay, d.autoDelay),
    smartGuide: o.smartGuide === "on" || o.smartGuide === "off" || o.smartGuide === "auto" ? o.smartGuide : d.smartGuide,
  };
}

export function getAudioPrefs(): AudioPrefs {
  if (!cache) {
    try {
      cache = sanitize(JSON.parse(globalThis.localStorage?.getItem(KEY) || "{}"));
    } catch {
      cache = { ...DEFAULT_AUDIO_PREFS };
    }
  }
  return cache;
}

export function setAudioPrefs(patch: Partial<AudioPrefs>): AudioPrefs {
  const next = sanitize({ ...getAudioPrefs(), ...patch });
  cache = next;
  try {
    globalThis.localStorage?.setItem(KEY, JSON.stringify(next));
  } catch {
    /* private mode: keep in memory */
  }
  for (const cb of [...listeners]) cb(next);
  return next;
}

export function onAudioPrefs(cb: (p: AudioPrefs) => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/** any effect that changes the voice sound is on */
export function fxActive(p: AudioPrefs): boolean {
  return p.echo || p.reverb !== "off" || p.studio;
}

/** is the smart guide on for a player of this difficulty? */
export function smartGuideOn(mode: SmartGuideMode, difficulty: string): boolean {
  return mode === "on" || (mode === "auto" && difficulty === "easy");
}

/* ------------------------------------------------------------------ auto-delay undo record */

const AUTO_DELAY_KEY = "karaokey.autoDelayLast";

export interface AutoDelayRecord {
  deviceId: string;
  /** latency before the adjustment (ms) */
  from: number;
  /** latency applied (ms) */
  to: number;
  confidence: number;
  at: number;
  song?: string;
}

let recCache: { r: AutoDelayRecord | null } | null = null;

/** last automatic delay adjustment (for "Undo" in Settings). Stable object between changes. */
export function getAutoDelayRecord(): AutoDelayRecord | null {
  if (!recCache) {
    let r: AutoDelayRecord | null = null;
    try {
      const v = JSON.parse(globalThis.localStorage?.getItem(AUTO_DELAY_KEY) || "null");
      r = v && typeof v.from === "number" && typeof v.to === "number" && typeof v.deviceId === "string" ? v : null;
    } catch {
      r = null;
    }
    recCache = { r };
  }
  return recCache.r;
}

export function setAutoDelayRecord(r: AutoDelayRecord | null) {
  try {
    if (r) globalThis.localStorage?.setItem(AUTO_DELAY_KEY, JSON.stringify(r));
    else globalThis.localStorage?.removeItem(AUTO_DELAY_KEY);
  } catch {
    /* ignore */
  }
  recCache = { r };
  for (const cb of [...listeners]) cb(getAudioPrefs());
}
