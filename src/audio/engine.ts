/**
 * Web Audio implementation of CONTRACT 3 (AudioEngine, Player, MicInput).
 */
import type { AudioEngine, MicDevice, MicInput, Mixer, OverlayTrack, PitchFrame, Player, VoiceRecorder } from "./types";
import { PitchDetectorCore, rmsDb, type PitchDetectorOptions } from "./pitch";
import { TakeBuffer, ctxToSongTime, overlayStart } from "./recorder";
import { stretchAudioBuffer } from "./stretchRunner";
import { AutoGain, LevelMeter, blockLevels } from "./autoGain";
import { VoiceFxChain, fxConfigOf } from "./voiceFx";
import { getAudioPrefs, onAudioPrefs } from "./prefs";
import { audioBufferBytes, stretchCache } from "./stretchCache";
// plain JS worklet, emitted as a static asset (no imports, so no bundling problems in worklet scope)
import workletUrl from "./mic-worklet.js?url&no-inline";

const LATENCY_KEY = "karaokey.micLatencyMs";
export const DEFAULT_LATENCY_MS = 150;
const HOP = 512;
const WINDOW = 2048;

type Src = string | ArrayBuffer;

export interface MicFilterOptions {
  /** high-pass corner in Hz (default 80: removes rumble, keeps low male fundamentals) */
  highpassHz?: number;
  /** low-pass corner in Hz (default 3500) */
  lowpassHz?: number;
}

/** Extra (non-contract) knobs on the engine. */
export interface KaraokeAudioEngine extends AudioEngine {
  /** detector settings used by mics opened afterwards (clarityThreshold, rmsGateDb, medianSize...) */
  pitchOptions: PitchDetectorOptions & MicFilterOptions;
  getLatency(deviceId: string): number;
  setLatency(deviceId: string, ms: number): void;
  /** mic monitor volume (also settable via Player.setMixer({monitor})) */
  setMonitor(v: number): void;
  /** resume the AudioContext (call from a user gesture if audio does not start) */
  resume(): Promise<void>;
  /** song tempo for the tempo-synced monitor echo (undefined: fixed echo time) */
  setSongTempo(bpm: number | undefined): void;
  /**
   * Delay of the PC mic monitor (mic -> speakers), ms. `measured` when the device has a beep-test
   * calibration (that round trip is the same path the monitor takes), else estimated from the
   * audio buffers.
   */
  monitorLatency(deviceId?: string): { ms: number; measured: boolean };
  /** has this device a saved (calibrated / adjusted) latency? */
  hasLatency(deviceId?: string): boolean;
}

/** monitoring through the PC adds this much delay or more: suggest headphones / direct monitoring */
export const MONITOR_WARN_MS = 30;

function loadLatencies(): Record<string, number> {
  try {
    return JSON.parse(globalThis.localStorage?.getItem(LATENCY_KEY) || "{}") || {};
  } catch {
    return {};
  }
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class Engine implements KaraokeAudioEngine {
  private _ctx?: AudioContext;
  private monitorBus?: GainNode;
  private fx?: VoiceFxChain;
  private songBpm: number | undefined;
  /** input-side latency the browser reports for the last opened mic, s */
  private inputLatency = 0.01;
  private workletReady?: Promise<void>;
  private lastRaw = -1;
  private anchorPerf = 0;
  pitchOptions: PitchDetectorOptions & MicFilterOptions = {};

  get ctx(): AudioContext {
    if (!this._ctx) {
      let ctx: AudioContext;
      try {
        ctx = new AudioContext({ latencyHint: 0, sampleRate: 48000 });
      } catch {
        try {
          ctx = new AudioContext({ latencyHint: "interactive", sampleRate: 48000 });
        } catch {
          ctx = new AudioContext({ latencyHint: "interactive" });
        }
      }
      this._ctx = ctx;
      this.monitorBus = ctx.createGain();
      const prefs = getAudioPrefs();
      this.monitorBus.gain.value = prefs.monitor;
      // voice effects sit on the monitor only (pitch detection and recording tap the mic before them)
      this.fx = new VoiceFxChain(ctx);
      this.fx.set(fxConfigOf(prefs), this.songBpm);
      this.monitorBus.connect(this.fx.input);
      this.fx.output.connect(ctx.destination);
      onAudioPrefs((p) => {
        this.setMonitor(p.monitor);
        this.fx?.set(fxConfigOf(p), this.songBpm);
      });
      if (typeof window !== "undefined") {
        const unlock = () => {
          if (ctx.state === "suspended") ctx.resume().catch(() => {});
          if (ctx.state === "running") {
            for (const ev of ["pointerdown", "keydown", "touchstart"]) window.removeEventListener(ev, unlock, true);
          }
        };
        for (const ev of ["pointerdown", "keydown", "touchstart"]) window.addEventListener(ev, unlock, true);
      }
    }
    return this._ctx;
  }

  async resume() {
    if (this.ctx.state !== "running") await this.ctx.resume();
  }

  /** seconds of output latency (what Player.now() subtracts) */
  outputLatency(): number {
    const c = this.ctx as AudioContext & { outputLatency?: number };
    return (c.outputLatency || 0) || c.baseLatency || 0;
  }

  /** ctx.currentTime interpolated with performance.now() between audio callbacks */
  smoothTime(): number {
    const raw = this.ctx.currentTime;
    const p = performance.now();
    if (raw !== this.lastRaw) {
      this.lastRaw = raw;
      this.anchorPerf = p;
      return raw;
    }
    if (this.ctx.state !== "running") return raw;
    return raw + Math.min((p - this.anchorPerf) / 1000, 0.04);
  }

  setMonitor(v: number) {
    void this.ctx;
    this.monitorBus!.gain.setTargetAtTime(Math.max(0, Math.min(1, v)), this.ctx.currentTime, 0.02);
  }

  setSongTempo(bpm: number | undefined) {
    this.songBpm = bpm;
    this.fx?.setTempo(bpm);
  }

  monitorLatency(deviceId?: string): { ms: number; measured: boolean } {
    const id = deviceId || "default";
    const saved = loadLatencies()[id];
    if (typeof saved === "number" && Number.isFinite(saved) && !id.startsWith("phone:")) return { ms: Math.max(0, Math.round(saved)), measured: true };
    const c = this.ctx as AudioContext & { outputLatency?: number };
    const out = (c.outputLatency || 0) + (c.baseLatency || 0);
    return { ms: Math.round((out + this.inputLatency) * 1000), measured: false };
  }

  hasLatency(deviceId?: string): boolean {
    return typeof loadLatencies()[deviceId || "default"] === "number";
  }

  getLatency(deviceId: string): number {
    const v = loadLatencies()[deviceId || "default"];
    return typeof v === "number" && Number.isFinite(v) ? v : DEFAULT_LATENCY_MS;
  }

  setLatency(deviceId: string, ms: number) {
    const all = loadLatencies();
    all[deviceId || "default"] = Math.round(ms);
    try {
      globalThis.localStorage?.setItem(LATENCY_KEY, JSON.stringify(all));
    } catch {
      /* ignore */
    }
  }

  createPlayer(): Player {
    return new WebPlayer(this);
  }

  async listMics(): Promise<MicDevice[]> {
    const md = navigator.mediaDevices;
    if (!md?.enumerateDevices) return [];
    let devs = (await md.enumerateDevices()).filter((d) => d.kind === "audioinput");
    if (devs.length && devs.every((d) => !d.label)) {
      // labels are hidden until permission is granted
      try {
        const s = await md.getUserMedia({ audio: true });
        s.getTracks().forEach((t) => t.stop());
        devs = (await md.enumerateDevices()).filter((d) => d.kind === "audioinput");
      } catch {
        /* permission denied: return unlabeled */
      }
    }
    return devs.map((d, i) => ({ deviceId: d.deviceId, label: d.label || `Microphone ${i + 1}` }));
  }

  private async getStream(deviceId?: string): Promise<MediaStream> {
    const audio: MediaTrackConstraints = {
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
      channelCount: { ideal: 2 },
    };
    if (deviceId && deviceId !== "default") audio.deviceId = { exact: deviceId };
    return navigator.mediaDevices.getUserMedia({ audio });
  }

  async ensureWorklet(): Promise<void> {
    if (!this.workletReady) {
      this.workletReady = this.ctx.audioWorklet.addModule(workletUrl).catch((e) => {
        this.workletReady = undefined;
        throw e;
      });
    }
    return this.workletReady;
  }

  private captureNode(hop = HOP): AudioWorkletNode {
    return new AudioWorkletNode(this.ctx, "karaokey-mic-capture", {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      channelCount: 1,
      channelCountMode: "explicit",
      processorOptions: { hop },
    });
  }

  /** silent sink so the capture node is always pulled by the render graph */
  private sink(): GainNode {
    const g = this.ctx.createGain();
    g.gain.value = 0;
    g.connect(this.ctx.destination);
    return g;
  }

  async openMic(opts: { deviceId?: string; channel?: number; songClock: () => number }): Promise<MicInput> {
    const ctx = this.ctx;
    const [stream] = await Promise.all([this.getStream(opts.deviceId), this.ensureWorklet()]);
    const track = stream.getAudioTracks()[0];
    const settings = track?.getSettings() ?? {};
    const deviceId = opts.deviceId || settings.deviceId || "default";
    const channels = settings.channelCount ?? 1;
    const reported = (settings as MediaTrackSettings & { latency?: number }).latency;
    if (typeof reported === "number" && reported > 0 && reported < 1) this.inputLatency = reported;
    const channel = Math.max(0, Math.min(opts.channel ?? 0, Math.max(0, channels - 1), 1));

    const po = this.pitchOptions;
    const source = ctx.createMediaStreamSource(stream);
    const splitter = ctx.createChannelSplitter(2);
    const hp = ctx.createBiquadFilter();
    hp.type = "highpass";
    hp.frequency.value = po.highpassHz ?? 80;
    hp.Q.value = 0.707;
    const lp = ctx.createBiquadFilter();
    lp.type = "lowpass";
    lp.frequency.value = po.lowpassHz ?? 3500;
    lp.Q.value = 0.707;
    const node = this.captureNode();
    const sink = this.sink();
    source.connect(splitter);
    splitter.connect(hp, channel);
    hp.connect(lp).connect(node).connect(sink);
    const monitor = ctx.createGain(); // per-mic tap into the shared monitor bus
    splitter.connect(monitor, channel);
    monitor.connect(this.monitorBus!);
    // raw (pre-filter, pre-gain) level for the HUD meter and clipping warning
    const meterTap = ctx.createAnalyser();
    meterTap.fftSize = 1024;
    splitter.connect(meterTap, channel);
    const meterBuf = new Float32Array(meterTap.fftSize);
    const meter = new LevelMeter();
    let meterWall = 0;
    // digital gain for quiet mics, applied to the detector's samples only
    const autoGain = new AutoGain({ gateDb: po.rmsGateDb ?? -45 });
    autoGain.enabled = getAudioPrefs().autoGain;
    const offPrefs = onAudioPrefs((p) => {
      autoGain.enabled = p.autoGain;
    });
    let firstSampleCtx = NaN;

    const detector = new PitchDetectorCore({ ...po, sampleRate: ctx.sampleRate, windowSize: WINDOW });
    const win = new Float32Array(WINDOW);
    let filled = 0;
    const listeners = new Set<(f: PitchFrame) => void>();
    const engine = this;
    let latencyMs = this.getLatency(deviceId);
    const halfWin = WINDOW / 2 / ctx.sampleRate;

    node.port.onmessage = (e: MessageEvent<{ samples: Float32Array; endTime: number }>) => {
      const { samples, endTime } = e.data;
      const h = samples.length;
      if (Number.isNaN(firstSampleCtx)) firstSampleCtx = endTime - h / ctx.sampleRate;
      autoGain.update(rmsDb(samples), h / ctx.sampleRate);
      const g = autoGain.linear;
      if (g !== 1) for (let i = 0; i < h; i++) samples[i] *= g;
      win.copyWithin(0, h);
      win.set(samples, WINDOW - h);
      filled = Math.min(WINDOW, filled + h);
      if (filled < WINDOW || listeners.size === 0) return;
      const r = detector.process(win);
      const centerCtx = endTime - halfWin;
      // songClock() is the heard song time (output latency already subtracted, see Player.now()).
      // Song time at ctx time X = songClock() + outLat - (ctx.currentTime - X). Mic latency is the
      // full round trip measured by calibrateLatency (scheduled output -> captured input).
      const t = ctxToSongTime(centerCtx, ctx.currentTime, opts.songClock(), engine.outputLatency(), latencyMs);
      const f: PitchFrame = { t, hz: r.hz, midi: r.midi, clarity: r.clarity, db: r.db };
      for (const cb of listeners) cb(f);
    };

    let stopped = false;
    const recorders = new Set<VoiceRecorder>();
    /** raw (pre-filter, pre-gain) tap of the chosen channel into a song-timeline take buffer */
    const record = (ro?: { maxSec?: number }): VoiceRecorder => {
      const buf = new TakeBuffer(ctx.sampleRate, ro?.maxSec ?? 15 * 60);
      const cap = this.captureNode(2048); // ~23 messages/s
      const capSink = this.sink();
      splitter.connect(cap, channel);
      cap.connect(capSink);
      let active = false;
      let done = false;
      cap.port.onmessage = (e: MessageEvent<{ samples: Float32Array; endTime: number }>) => {
        if (!active) return;
        const { samples, endTime } = e.data;
        const startCtx = endTime - samples.length / ctx.sampleRate;
        buf.write(ctxToSongTime(startCtx, ctx.currentTime, opts.songClock(), engine.outputLatency(), latencyMs), samples);
      };
      const rec: VoiceRecorder = {
        get active() {
          return active;
        },
        set active(v: boolean) {
          if (v && !active) buf.breakChain();
          active = v && !done;
        },
        get seconds() {
          return buf.seconds;
        },
        take: () => buf.take(),
        reset: () => buf.reset(),
        stop() {
          if (done) return;
          done = true;
          active = false;
          cap.port.postMessage("stop");
          cap.port.onmessage = null;
          try {
            splitter.disconnect(cap);
          } catch {
            /* already gone */
          }
          cap.disconnect();
          capSink.disconnect();
          recorders.delete(rec);
        },
      };
      recorders.add(rec);
      return rec;
    };
    const mic: MicInput & { readonly firstSampleCtx: number } = {
      deviceId,
      /** ctx time of the first captured sample (dev: align a fake-capture file with the song) */
      get firstSampleCtx() {
        return firstSampleCtx;
      },
      channel,
      get latencyMs() {
        return latencyMs;
      },
      set latencyMs(v: number) {
        latencyMs = v;
        engine.setLatency(deviceId, v);
      },
      onFrame(cb) {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
      record,
      levels() {
        const now = performance.now();
        const dt = meterWall ? Math.min(0.2, (now - meterWall) / 1000) : 0.016;
        meterWall = now;
        meterTap.getFloatTimeDomainData(meterBuf);
        meter.push(blockLevels(meterBuf), now, dt);
        return { rmsDb: meter.rmsDb, peakDb: meter.peakDb, clipping: meter.clipping(now), gainDb: autoGain.enabled ? autoGain.gainDb : 0 };
      },
      stop() {
        if (stopped) return;
        stopped = true;
        offPrefs();
        listeners.clear();
        for (const r of [...recorders]) r.stop();
        node.port.postMessage("stop");
        node.port.onmessage = null;
        for (const n of [source, splitter, hp, lp, node, sink, monitor, meterTap]) n.disconnect();
        stream.getTracks().forEach((t) => t.stop());
      },
    };
    return mic;
  }

  async calibrateLatency(deviceId?: string): Promise<number | null> {
    const ctx = this.ctx;
    await this.resume();
    const [stream] = await Promise.all([this.getStream(deviceId), this.ensureWorklet()]);
    const settings = stream.getAudioTracks()[0]?.getSettings() ?? {};
    const source = ctx.createMediaStreamSource(stream);
    const bp = ctx.createBiquadFilter();
    bp.type = "bandpass";
    bp.frequency.value = 1000;
    bp.Q.value = 4;
    const node = this.captureNode();
    const sink = this.sink();
    source.connect(bp).connect(node).connect(sink);
    const hops: { samples: Float32Array; endTime: number }[] = [];
    node.port.onmessage = (e) => hops.push(e.data);

    const N = 5;
    const SPACING = 0.7;
    const out = ctx.createGain();
    out.connect(ctx.destination);
    try {
      await sleep(400); // let capture settle, gather noise floor
      const T0 = ctx.currentTime + 0.3;
      const times: number[] = [];
      for (let i = 0; i < N; i++) {
        const Ti = T0 + i * SPACING;
        times.push(Ti);
        const osc = ctx.createOscillator();
        osc.frequency.value = 1000;
        const g = ctx.createGain();
        g.gain.setValueAtTime(0, 0);
        g.gain.setValueAtTime(0, Ti);
        g.gain.linearRampToValueAtTime(0.7, Ti + 0.002);
        g.gain.setValueAtTime(0.7, Ti + 0.06);
        g.gain.linearRampToValueAtTime(0, Ti + 0.07);
        osc.connect(g).connect(out);
        osc.start(Ti - 0.01);
        osc.stop(Ti + 0.1);
      }
      const endAt = T0 + N * SPACING + 0.2;
      while (ctx.currentTime < endAt) await sleep(50);
      await sleep(100);
      if (!hops.length) return null;
      const sr = ctx.sampleRate;
      const total = hops.reduce((a, h) => a + h.samples.length, 0);
      const sig = new Float32Array(total);
      let o = 0;
      for (const h of hops) {
        sig.set(h.samples, o);
        o += h.samples.length;
      }
      const t0 = hops[0].endTime - hops[0].samples.length / sr; // ctx time of sig[0]
      const ms = detectOnsets(sig, sr, t0, times, SPACING - 0.1);
      if (ms === null) return null;
      this.setLatency(deviceId || settings.deviceId || "default", ms);
      return ms;
    } finally {
      node.port.postMessage("stop");
      for (const n of [source, bp, node, sink, out]) n.disconnect();
      stream.getTracks().forEach((t) => t.stop());
    }
  }
}

/**
 * Find beep onsets in a recorded signal. sig[0] is at ctx time t0; beeps were scheduled at `times`.
 * Returns median delay in ms, or null when fewer than 3 beeps were detected.
 */
export function detectOnsets(sig: Float32Array, sr: number, t0: number, times: number[], searchSec: number): number | null {
  const idx = (t: number) => Math.max(0, Math.min(sig.length, Math.round((t - t0) * sr)));
  // noise floor: before the first beep
  const nEnd = idx(times[0]);
  let noisePeak = 0;
  let noiseSum = 0;
  for (let i = 0; i < nEnd; i++) {
    const a = Math.abs(sig[i]);
    noiseSum += a * a;
    if (a > noisePeak) noisePeak = a;
  }
  const noiseRms = nEnd ? Math.sqrt(noiseSum / nEnd) : 0;
  const delays: number[] = [];
  for (const T of times) {
    const a = idx(T);
    const b = idx(T + searchSec);
    let peak = 0;
    for (let i = a; i < b; i++) peak = Math.max(peak, Math.abs(sig[i]));
    if (peak < Math.max(noiseRms * 6, noisePeak * 1.5, 1e-4)) continue;
    const thr = Math.max(peak * 0.3, noisePeak * 1.2);
    for (let i = a; i < b; i++) {
      if (Math.abs(sig[i]) >= thr) {
        delays.push((t0 + i / sr - T) * 1000);
        break;
      }
    }
  }
  if (delays.length < 3) return null;
  return Math.round(median(delays));
}

interface StretchSet {
  backing?: AudioBuffer;
  guide?: AudioBuffer;
}

/**
 * how many slowed-down versions one player keeps (a 4-min song at 0.5x is ~180 MB of float samples
 * per stem); across players the total is capped by `stretchCache` (LRU within a byte budget)
 */
const STRETCH_CACHE = 2;
let playerIds = 0;

class WebPlayer implements Player {
  private readonly id = ++playerIds;
  private backing?: AudioBuffer;
  private guide?: AudioBuffer;
  private backingIn: GainNode;
  private backingGain: GainNode;
  private guideGain: GainNode;
  private tap: AnalyserNode | null = null;
  private sources: AudioBufferSourceNode[] = [];
  private startedCtx = 0;
  private offset = 0;
  private rate = 1;
  /** true when the running sources play time-stretched buffers (playbackRate 1) */
  private stretchedNow = false;
  private _playing = false;
  private lastNow = -Infinity;
  private token = 0;
  /** bumps on load/dispose: in-flight stretch jobs for an older song are dropped */
  private gen = 0;
  private stretched = new Map<number, StretchSet>();
  private pending = new Map<number, { p: Promise<boolean>; progress: Set<(p: number) => void>; signal: { cancelled: boolean } }>();
  private endedCbs = new Set<() => void>();
  private mixer: Mixer = { backing: 1, guide: 0, monitor: 0 };
  private overlay: OverlayTrack[] = [];
  private overlayGains: GainNode[] = [];
  /** overlay sources started by the last play() (replays: the recorded voice) */
  overlaySources: AudioBufferSourceNode[] = [];
  duration = 0;

  constructor(private engine: Engine) {
    const ctx = engine.ctx;
    this.backingIn = ctx.createGain();
    this.backingGain = ctx.createGain();
    this.guideGain = ctx.createGain();
    this.backingIn.connect(this.backingGain);
    this.backingGain.connect(ctx.destination);
    this.guideGain.connect(ctx.destination);
    this.applyMixer();
  }

  get playing() {
    return this._playing;
  }

  private async decode(src: Src): Promise<AudioBuffer> {
    let data: ArrayBuffer;
    if (typeof src === "string") {
      const r = await fetch(src);
      if (!r.ok) throw new Error(`audio fetch failed ${r.status}: ${src}`);
      data = await r.arrayBuffer();
    } else data = src.slice(0); // decodeAudioData detaches its input
    return this.engine.ctx.decodeAudioData(data);
  }

  async load(src: { audio?: Src; instrumental?: Src; vocals?: Src }): Promise<void> {
    this.stopSources();
    this._playing = false;
    this.dropStretched();
    const [audio, inst, voc] = await Promise.all([
      src.audio ? this.decode(src.audio) : undefined,
      src.instrumental ? this.decode(src.instrumental) : undefined,
      src.vocals ? this.decode(src.vocals) : undefined,
    ]);
    this.backing = inst ?? audio;
    // with only a full mix there is no separate guide: the guide slider does nothing
    this.guide = this.backing ? voc : undefined;
    if (!this.backing && voc) this.backing = voc;
    this.duration = Math.max(this.backing?.duration ?? 0, this.guide?.duration ?? 0);
    this.offset = 0;
    this.lastNow = -Infinity;
  }

  private cacheKey(k: number): string {
    return `${this.id}:${k}`;
  }

  private dropStretched() {
    this.gen++;
    for (const j of this.pending.values()) j.signal.cancelled = true;
    this.pending.clear();
    for (const k of this.stretched.keys()) stretchCache.remove(this.cacheKey(k));
    this.stretched.clear();
  }

  private stopSources() {
    this.token++;
    for (const s of this.sources) {
      s.onended = null;
      try {
        s.stop();
      } catch {
        /* not started */
      }
      s.disconnect();
    }
    this.sources = [];
    for (const s of this.overlaySources) {
      try {
        s.stop();
      } catch {
        /* not started */
      }
      s.disconnect();
    }
    this.overlaySources = [];
  }

  setOverlay(tracks: OverlayTrack[]): void {
    for (const g of this.overlayGains) g.disconnect();
    this.overlay = tracks.slice();
    this.overlayGains = this.overlay.map((t) => {
      const g = this.engine.ctx.createGain();
      g.gain.value = t.gain ?? 1;
      g.connect(this.engine.ctx.destination);
      return g;
    });
    if (this._playing) this.play(this.position());
  }

  /** song position (not latency compensated) at ctx time */
  private position(ctxTime = this.engine.ctx.currentTime): number {
    return this._playing ? this.offset + (ctxTime - this.startedCtx) * this.rate : this.offset;
  }

  private static key(rate: number): number {
    return Math.round(rate * 1000) / 1000;
  }

  preservesPitch(rate: number): boolean {
    const k = WebPlayer.key(rate);
    return k === 1 || this.stretched.has(k);
  }

  prepareRate(rate: number, onProgress?: (p: number) => void): Promise<boolean> {
    const k = WebPlayer.key(Math.max(0.25, Math.min(1, rate || 1)));
    if (k === 1 || this.stretched.has(k)) {
      onProgress?.(1);
      return Promise.resolve(k === 1 || !!this.stretched.get(k));
    }
    if (!this.backing) return Promise.resolve(false);
    const running = this.pending.get(k);
    if (running) {
      if (onProgress) running.progress.add(onProgress);
      return running.p;
    }
    const gen = this.gen;
    const progress = new Set<(p: number) => void>();
    if (onProgress) progress.add(onProgress);
    const signal = { cancelled: false };
    const ctx = this.engine.ctx;
    const bufs = [this.backing, this.guide].filter((b): b is AudioBuffer => !!b);
    const parts = bufs.map(() => 0);
    const report = () => {
      const p = parts.reduce((a, b) => a + b, 0) / parts.length;
      for (const cb of progress) cb(p);
    };
    const t0 = performance.now();
    const p = Promise.all(
      bufs.map((b, i) =>
        stretchAudioBuffer(ctx, b, k, (v) => {
          parts[i] = v;
          report();
        }, signal),
      ),
    ).then(
      (res) => {
        this.pending.delete(k);
        if (gen !== this.gen) return false;
        const set: StretchSet = { backing: res[0].buffer, guide: this.guide ? res[1]?.buffer : undefined };
        this.stretched.set(k, set);
        while (this.stretched.size > STRETCH_CACHE) {
          // evict the oldest rate that is not in use
          const old = [...this.stretched.keys()].find((r) => r !== WebPlayer.key(this.rate));
          if (old === undefined) break;
          this.stretched.delete(old);
          stretchCache.remove(this.cacheKey(old));
        }
        // global budget: may evict other players' (or this player's older) slowed versions
        stretchCache.add(
          this.cacheKey(k),
          audioBufferBytes(set.backing) + audioBufferBytes(set.guide),
          () => this.stretched.delete(k),
          () => WebPlayer.key(this.rate) === k,
        );
        console.info(`[audio] time-stretch ${k}x ready in ${Math.round(performance.now() - t0)} ms (${res.map((r) => Math.round(r.ms) + " ms" + (r.inWorker ? " worker" : " main")).join(", ")})`);
        // setRate(k) was called before the stretch was ready: swap in place now
        if (WebPlayer.key(this.rate) === k && !this.stretchedNow && this._playing) this.play(this.position());
        return true;
      },
      (e) => {
        this.pending.delete(k);
        if (!signal.cancelled) console.warn("[audio] time-stretch failed, falling back to resampling", e);
        return false;
      },
    );
    this.pending.set(k, { p, progress, signal });
    return p;
  }

  /** buffers to play at the current rate and whether they are time-stretched */
  private active(): { backing?: AudioBuffer; guide?: AudioBuffer; stretched: boolean } {
    const k = WebPlayer.key(this.rate);
    const set = k !== 1 ? this.stretched.get(k) : undefined;
    if (set) {
      stretchCache.touch(this.cacheKey(k));
      return { backing: set.backing, guide: set.guide, stretched: true };
    }
    return { backing: this.backing, guide: this.guide, stretched: false };
  }

  play(fromSec?: number): void {
    const ctx = this.engine.ctx;
    if (ctx.state !== "running") ctx.resume().catch(() => {});
    let from = fromSec ?? (this._playing ? this.position() : this.offset);
    if (!(from >= 0)) from = 0;
    if (from >= this.duration && fromSec === undefined) from = 0;
    this.stopSources();
    this.offset = from;
    this.lastNow = -Infinity;
    const token = this.token;
    const act = this.active();
    this.stretchedNow = act.stretched;
    // stretched buffers run at playbackRate 1 and are 1/rate long: buffer time = song time / rate
    const scale = act.stretched ? this.rate : 1;
    const pbr = act.stretched ? 1 : this.rate;
    const longest = (act.guide?.duration ?? 0) > (act.backing?.duration ?? 0) ? act.guide : act.backing;
    for (const [buf, dest] of [
      [act.backing, this.backingIn],
      [act.guide, this.guideGain],
    ] as const) {
      if (!buf) continue;
      const s = ctx.createBufferSource();
      s.buffer = buf;
      s.playbackRate.value = pbr;
      s.connect(dest);
      if (buf === longest) {
        s.onended = () => {
          if (token !== this.token || !this._playing) return;
          this.offset = this.duration;
          this._playing = false;
          this.sources = [];
          for (const cb of [...this.endedCbs]) cb();
        };
      }
      const at = from / scale;
      if (at < buf.duration) s.start(0, at);
      else if (buf === longest) s.start(0, Math.max(0, buf.duration - 0.001));
      this.sources.push(s);
    }
    // overlays (recorded voice) follow the song clock; at 1x only (replays never slow down)
    this.overlay.forEach((o, i) => {
      if (this.rate !== 1) return;
      const { when, offset } = overlayStart(o.at, from);
      if (offset >= o.buffer.duration) return;
      const s = ctx.createBufferSource();
      s.buffer = o.buffer;
      s.connect(this.overlayGains[i]);
      s.start(ctx.currentTime + when, offset);
      this.overlaySources.push(s);
    });
    this.startedCtx = ctx.currentTime;
    this._playing = this.sources.length > 0;
  }

  pause(): void {
    if (!this._playing) return;
    this.offset = Math.min(this.position(), this.duration);
    this._playing = false;
    this.stopSources();
  }

  seek(sec: number): void {
    const s = Math.max(0, Math.min(sec, this.duration || sec));
    if (this._playing) this.play(s);
    else {
      this.offset = s;
      this.lastNow = -Infinity;
    }
  }

  setRate(rate: number): void {
    const r = Math.max(0.25, Math.min(2, rate || 1));
    if (r === this.rate) return;
    const pos = this.position();
    const wasPlaying = this._playing;
    if (wasPlaying) {
      this.offset = pos;
      this.startedCtx = this.engine.ctx.currentTime;
    }
    this.rate = r;
    const k = WebPlayer.key(r);
    const want = k !== 1 && this.stretched.has(k);
    if (wasPlaying) {
      if (want || this.stretchedNow) this.play(pos); // switch buffer set
      else {
        const ctx = this.engine.ctx;
        for (const s of this.sources) s.playbackRate.setValueAtTime(r, ctx.currentTime);
      }
    }
    // slow-down without a prepared stretch: resample now, swap to the pitch-preserving version when ready
    if (k < 1 && !want) void this.prepareRate(k);
  }

  now(): number {
    if (!this._playing) return this.offset;
    const t = this.position(this.engine.smoothTime()) - this.engine.outputLatency() * this.rate;
    if (t < this.lastNow) return this.lastNow;
    this.lastNow = t;
    return t;
  }

  analyser(): AnalyserNode | null {
    if (!this.tap) {
      try {
        this.tap = this.engine.ctx.createAnalyser();
        this.tap.fftSize = 512;
        this.tap.smoothingTimeConstant = 0.5;
        this.backingIn.connect(this.tap);
      } catch {
        this.tap = null;
      }
    }
    return this.tap;
  }

  setMixer(m: Partial<Mixer>): void {
    this.mixer = { ...this.mixer, ...m };
    this.applyMixer();
    if (m.monitor !== undefined) this.engine.setMonitor(m.monitor);
  }

  private applyMixer() {
    const t = this.engine.ctx.currentTime;
    const c = (v: number) => Math.max(0, Math.min(1, v));
    this.backingGain.gain.setTargetAtTime(c(this.mixer.backing), t, 0.015);
    this.guideGain.gain.setTargetAtTime(c(this.mixer.guide), t, 0.015);
  }

  onEnded(cb: () => void): () => void {
    this.endedCbs.add(cb);
    return () => this.endedCbs.delete(cb);
  }

  dispose(): void {
    this.stopSources();
    this._playing = false;
    this.endedCbs.clear();
    this.dropStretched();
    this.backingIn.disconnect();
    this.backingGain.disconnect();
    this.guideGain.disconnect();
    for (const g of this.overlayGains) g.disconnect();
    this.overlayGains = [];
    this.overlay = [];
    this.tap?.disconnect();
    this.tap = null;
    this.backing = this.guide = undefined;
  }
}

let engine: Engine | undefined;

export function getAudioEngine(): KaraokeAudioEngine {
  if (!engine) engine = new Engine();
  return engine;
}
