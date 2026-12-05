/**
 * Web Audio implementation of CONTRACT 3 (AudioEngine, Player, MicInput).
 */
import type { AudioEngine, MicDevice, MicInput, Mixer, PitchFrame, Player } from "./types";
import { PitchDetectorCore, type PitchDetectorOptions } from "./pitch";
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
}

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
      this.monitorBus.gain.value = 0;
      this.monitorBus.connect(ctx.destination);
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

  private captureNode(): AudioWorkletNode {
    return new AudioWorkletNode(this.ctx, "karaokey-mic-capture", {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      channelCount: 1,
      channelCountMode: "explicit",
      processorOptions: { hop: HOP },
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
      win.copyWithin(0, h);
      win.set(samples, WINDOW - h);
      filled = Math.min(WINDOW, filled + h);
      if (filled < WINDOW || listeners.size === 0) return;
      const r = detector.process(win);
      const centerCtx = endTime - halfWin;
      // songClock() is the heard song time (output latency already subtracted, see Player.now()).
      // Song time at ctx time X = songClock() + outLat - (ctx.currentTime - X). Mic latency is the
      // full round trip measured by calibrateLatency (scheduled output -> captured input).
      const t = opts.songClock() + engine.outputLatency() - (ctx.currentTime - centerCtx) - latencyMs / 1000;
      const f: PitchFrame = { t, hz: r.hz, midi: r.midi, clarity: r.clarity, db: r.db };
      for (const cb of listeners) cb(f);
    };

    let stopped = false;
    const mic: MicInput = {
      deviceId,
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
      stop() {
        if (stopped) return;
        stopped = true;
        listeners.clear();
        node.port.postMessage("stop");
        node.port.onmessage = null;
        for (const n of [source, splitter, hp, lp, node, sink, monitor]) n.disconnect();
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

class WebPlayer implements Player {
  private backing?: AudioBuffer;
  private guide?: AudioBuffer;
  private backingGain: GainNode;
  private guideGain: GainNode;
  private sources: AudioBufferSourceNode[] = [];
  private startedCtx = 0;
  private offset = 0;
  private rate = 1;
  private _playing = false;
  private lastNow = -Infinity;
  private token = 0;
  private endedCbs = new Set<() => void>();
  private mixer: Mixer = { backing: 1, guide: 0, monitor: 0 };
  duration = 0;

  constructor(private engine: Engine) {
    const ctx = engine.ctx;
    this.backingGain = ctx.createGain();
    this.guideGain = ctx.createGain();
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
  }

  /** song position (not latency compensated) at ctx time */
  private position(ctxTime = this.engine.ctx.currentTime): number {
    return this._playing ? this.offset + (ctxTime - this.startedCtx) * this.rate : this.offset;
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
    const longest = (this.guide?.duration ?? 0) > (this.backing?.duration ?? 0) ? this.guide : this.backing;
    for (const [buf, gain] of [
      [this.backing, this.backingGain],
      [this.guide, this.guideGain],
    ] as const) {
      if (!buf) continue;
      const s = ctx.createBufferSource();
      s.buffer = buf;
      s.playbackRate.value = this.rate;
      s.connect(gain);
      if (buf === longest) {
        s.onended = () => {
          if (token !== this.token || !this._playing) return;
          this.offset = this.duration;
          this._playing = false;
          this.sources = [];
          for (const cb of [...this.endedCbs]) cb();
        };
      }
      if (from < buf.duration) s.start(0, from);
      else if (buf === longest) s.start(0, Math.max(0, buf.duration - 0.001));
      this.sources.push(s);
    }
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
    if (this._playing) {
      const ctx = this.engine.ctx;
      this.offset = this.position();
      this.startedCtx = ctx.currentTime;
      for (const s of this.sources) s.playbackRate.setValueAtTime(r, ctx.currentTime);
    }
    this.rate = r;
  }

  now(): number {
    if (!this._playing) return this.offset;
    const t = this.position(this.engine.smoothTime()) - this.engine.outputLatency() * this.rate;
    if (t < this.lastNow) return this.lastNow;
    this.lastNow = t;
    return t;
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
    this.backingGain.disconnect();
    this.guideGain.disconnect();
    this.backing = this.guide = undefined;
  }
}

let engine: Engine | undefined;

export function getAudioEngine(): KaraokeAudioEngine {
  if (!engine) engine = new Engine();
  return engine;
}
