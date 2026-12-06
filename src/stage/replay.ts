/**
 * Performances: what the stage recorded during the last song (pitch frames + raw voice per singer),
 * kept in memory for instant replays on the results screen, and optionally saved as files.
 *
 * Privacy: recording into memory is always on (replays need it, party mode included) and only the
 * LAST performance is kept; it is dropped when the next song starts. Files are written only when the
 * "Record performances" setting (`recordPerformances`, default off) is on.
 */
import type { PitchFrame, VoiceTake } from "../audio/types";
import type { SongEntry } from "../chart/types";
import type { LineResult } from "../score/types";
import type { PlayerSetup } from "./types";
import { getAudioEngine, platform } from "./deps";
import { bestMomentWindow, encodeAudio, mixLevels, synthTake, takePeak, takeToFloat, voiceGain, VoiceFxChain, type FxConfig } from "../audio";
import { recordingFileName } from "../platform";

export const RECORD_SETTING = "recordPerformances";

export interface PerformanceTake {
  name: string;
  color: string;
  trackIndex: number;
  /** recorded pitch frames, sorted by song time */
  frames: PitchFrame[];
  /** raw mic audio on the song timeline (null: demo singer / no recorder -> hum synthesised from frames) */
  voice: VoiceTake | null;
}

export interface Performance {
  id: string;
  entryId: string;
  createdAt: number;
  /** song end used by the stage (s) */
  endTime: number;
  takes: PerformanceTake[];
  /**
   * Voice effects to apply to the saved MIX (the singer's monitor effects, when "apply effects to the
   * mix recording" is on). Raw voice files and the in-memory takes are always dry.
   */
  fx?: FxConfig & { bpm?: number };
}

let last: Performance | null = null;
const synthCache = new WeakMap<PerformanceTake, VoiceTake | null>();

export function setLastPerformance(p: Performance | null) {
  last = p;
}
export function getPerformance(id: string | undefined): Performance | null {
  return id && last && last.id === id ? last : null;
}
/** drop the in-memory recording (a new song starts) */
export function clearPerformance() {
  last = null;
}
/**
 * The results screen (the only place a replay can be opened) is gone: free the recording now
 * instead of holding the voice takes + pitch frames until the next song starts.
 */
export function releasePerformance(id: string | undefined) {
  if (id && last?.id === id) last = null;
}

/** the voice to play for a take: the real recording, or a hum synthesised from its pitch frames */
export function voiceOf(t: PerformanceTake, sampleRate = 48000): VoiceTake | null {
  if (t.voice) return t.voice;
  if (!synthCache.has(t)) synthCache.set(t, synthTake(t.frames, sampleRate));
  return synthCache.get(t) ?? null;
}

/** AudioBuffer of a take's voice in song window [from, to); `at` = song time of its first sample */
export function voiceBuffer(ctx: BaseAudioContext, take: VoiceTake, from = -Infinity, to = Infinity): { buffer: AudioBuffer; at: number; gain: number } | null {
  const w = takeToFloat(take, from, to);
  if (!w.data.length) return null;
  const buffer = ctx.createBuffer(1, w.data.length, take.sampleRate);
  buffer.copyToChannel(w.data, 0);
  return { buffer, at: w.t0, gain: voiceGain(takePeak(take), 0.7, 10) };
}

/** Best ~15 s window over every singer's lines. */
export function bestMoment(entry: SongEntry, players: PlayerSetup[], results: { lines?: LineResult[] }[], duration: number) {
  const lines = results.flatMap((r, i) => (r?.lines ?? []).map((l) => ({ ...l, trackIndex: players[i]?.trackIndex ?? 0 })));
  const tracks = entry.song.tracks;
  return bestMomentWindow(
    lines,
    (li, ti) => {
      const l = tracks[Math.max(0, Math.min(ti, tracks.length - 1))]?.lines[li];
      return l ? { start: l.start, end: l.end } : undefined;
    },
    duration,
  );
}

/* ------------------------------------------------------------------ saving */

async function backingBytes(entry: SongEntry): Promise<ArrayBuffer | null> {
  const h = entry.song.header;
  const rel = h.instrumental || h.audio;
  if (!rel) return null;
  try {
    const url = await platform.fileUrl(entry, rel);
    const r = await fetch(url);
    if (r.ok) return await r.arrayBuffer();
  } catch {
    /* try readFile */
  }
  try {
    return await platform.readFile(entry, rel);
  } catch {
    return null;
  }
}

/** Offline mixdown: backing + every voice (latency aligned, normalised, panned apart for duets). */
export async function mixPerformance(entry: SongEntry, perf: Performance, sampleRate = 48000): Promise<Float32Array[] | null> {
  const voices = perf.takes.map((t) => voiceOf(t, sampleRate)).filter((v): v is VoiceTake => !!v);
  const bytes = await backingBytes(entry);
  let backing: AudioBuffer | null = null;
  if (bytes) {
    try {
      backing = await getAudioEngine().ctx.decodeAudioData(bytes);
    } catch (e) {
      console.warn("[replay] backing decode failed", e);
    }
  }
  if (!backing && !voices.length) return null;
  const end = Math.max(backing?.duration ?? 0, ...voices.map((v) => v.t0 + v.samples.length / v.sampleRate));
  const len = Math.ceil(Math.min(end, perf.endTime + 2 || end) * sampleRate);
  if (len <= 0) return null;
  const off = new OfflineAudioContext(2, len, sampleRate);
  const lv = mixLevels(voices.length);
  if (backing) {
    const s = off.createBufferSource();
    s.buffer = backing;
    const g = off.createGain();
    g.gain.value = lv.backing;
    s.connect(g).connect(off.destination);
    s.start(0);
  }
  voices.forEach((v, i) => {
    const vb = voiceBuffer(off, v);
    if (!vb) return;
    const s = off.createBufferSource();
    s.buffer = vb.buffer;
    const g = off.createGain();
    g.gain.value = vb.gain * lv.voice;
    const pan = off.createStereoPanner();
    pan.pan.value = voices.length > 1 ? (i % 2 ? 0.3 : -0.3) : 0;
    s.connect(g).connect(pan);
    if (perf.fx) {
      const chain = new VoiceFxChain(off, true);
      chain.set(perf.fx, perf.fx.bpm);
      pan.connect(chain.input);
      chain.output.connect(off.destination);
    } else pan.connect(off.destination);
    // voice sample 0 is at song time `at`; the mix starts at song time 0
    if (vb.at >= 0) s.start(vb.at);
    else s.start(0, -vb.at);
  });
  const out = await off.startRendering();
  return [out.getChannelData(0), out.getChannelData(1)];
}

const saving = new WeakMap<Performance, Promise<number>>();

/**
 * Write each singer's voice (voice-only, padded so sample 0 = song start) and one mix with the
 * backing. Only real recordings are saved (demo hums are not). Resolves with the number of files.
 * Runs once per performance.
 */
export function savePerformance(entry: SongEntry, perf: Performance): Promise<number> {
  const have = saving.get(perf);
  if (have) return have;
  const p = (async () => {
    const rec = platform.recordings;
    const real = perf.takes.filter((t) => t.voice && t.voice.samples.length);
    if (!rec || !real.length) return 0;
    let n = 0;
    for (const t of real) {
      const v = t.voice!;
      const w = takeToFloat(v);
      const pad = Math.max(0, Math.round(v.t0 * v.sampleRate));
      const data = new Float32Array(pad + w.data.length);
      data.set(w.data, pad);
      const enc = await encodeAudio([data], v.sampleRate);
      await rec.save(entry, { name: recordingFileName(perf.createdAt, t.name, "voice", enc.ext), kind: "voice", singer: t.name, blob: enc.blob, createdAt: perf.createdAt });
      n++;
    }
    const sr = real[0].voice!.sampleRate;
    const mix = await mixPerformance(entry, { ...perf, takes: real }, sr);
    if (mix) {
      const enc = await encodeAudio(mix, sr);
      const who = real.map((t) => t.name).join(" & ");
      await rec.save(entry, { name: recordingFileName(perf.createdAt, who, "mix", enc.ext), kind: "mix", singer: who, blob: enc.blob, createdAt: perf.createdAt });
      n++;
    }
    return n;
  })();
  saving.set(perf, p);
  return p;
}
