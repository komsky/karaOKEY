/**
 * Voice effects for the mic monitor (and optionally the saved mix): tempo-synced echo, convolution
 * reverb with procedurally generated impulse responses, and a "Studio" strip (high-pass, gentle
 * compressor, presence lift). Effects only ever sit on the monitor path: pitch detection and the raw
 * recording tap the mic before them.
 *
 * Pure helpers (`echoDelaySec`, `makeImpulse`, `rt60`) are unit-tested; `VoiceFxChain` is Web Audio.
 */
import type { AudioPrefs, ReverbPreset } from "./prefs";

/** fixed echo time when not synced to the song (or the song has no usable BPM) */
export const ECHO_FIXED_SEC = 0.32;

/**
 * Echo delay for a song: one beat of the song tempo, folded into 100..200 BPM (0.3..0.6 s), which
 * also undoes UltraStar's quarter-beat BPM convention (#BPM is usually 1x, 2x or 4x the real tempo).
 */
export function echoDelaySec(bpm: number | undefined, sync = true): number {
  if (!sync || !bpm || !Number.isFinite(bpm) || bpm <= 0) return ECHO_FIXED_SEC;
  let b = bpm;
  for (let i = 0; i < 16 && b < 100; i++) b *= 2;
  for (let i = 0; i < 16 && b >= 200; i++) b /= 2;
  return 60 / b;
}

export interface ReverbSpec {
  /** IR length, s */
  length: number;
  /** decay time to -60 dB, s */
  rt60: number;
  /** pre-delay before the diffuse tail, s */
  preDelay: number;
  /** high-frequency damping: low-pass corner at the start / end of the tail, Hz */
  brightHz: number;
  darkHz: number;
  /** early reflections (time s, gain) */
  early: [number, number][];
  /** wet send level on the monitor */
  wet: number;
}

export const REVERB_SPECS: Record<Exclude<ReverbPreset, "off">, ReverbSpec> = {
  room: { length: 0.7, rt60: 0.45, preDelay: 0.004, brightHz: 9000, darkHz: 4000, early: [[0.011, 0.5], [0.017, 0.35], [0.026, 0.25]], wet: 0.28 },
  hall: { length: 2.6, rt60: 1.9, preDelay: 0.022, brightHz: 7000, darkHz: 2200, early: [[0.031, 0.35], [0.047, 0.28], [0.063, 0.2]], wet: 0.34 },
  stadium: { length: 5, rt60: 3.6, preDelay: 0.06, brightHz: 5000, darkHz: 1200, early: [[0.12, 0.3], [0.21, 0.18], [0.34, 0.1]], wet: 0.36 },
};

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Stereo impulse response: decorrelated noise with an exponential decay (rt60), time-varying
 * low-pass damping (the tail gets darker), a few early reflections, and pre-delay. Normalised to
 * unit energy so presets sit at similar loudness. Deterministic for a seed.
 */
export function makeImpulse(sampleRate: number, preset: Exclude<ReverbPreset, "off">, seed = 1): [Float32Array<ArrayBuffer>, Float32Array<ArrayBuffer>] {
  const s = REVERB_SPECS[preset];
  const n = Math.max(1, Math.round(s.length * sampleRate));
  const pre = Math.round(s.preDelay * sampleRate);
  const out: [Float32Array<ArrayBuffer>, Float32Array<ArrayBuffer>] = [new Float32Array(n), new Float32Array(n)];
  for (let ch = 0; ch < 2; ch++) {
    const rnd = mulberry32(seed * 7919 + ch * 104729 + 1);
    const d = out[ch];
    let lp = 0;
    for (let i = pre; i < n; i++) {
      const t = (i - pre) / sampleRate;
      const env = Math.pow(10, (-3 * t) / s.rt60); // -60 dB at rt60
      // corner sweeps from bright to dark over the decay
      const k = Math.min(1, t / s.rt60);
      const fc = s.brightHz * Math.pow(s.darkHz / s.brightHz, k);
      const a = 1 - Math.exp((-2 * Math.PI * fc) / sampleRate);
      lp += a * (rnd() * 2 - 1 - lp);
      // fade-in over 5 ms so the tail does not click on top of the early reflections
      const fade = Math.min(1, t / 0.005);
      d[i] = lp * env * fade;
    }
    // early reflections (slightly different per side for width)
    for (const [et, eg] of s.early) {
      const i = pre + Math.round((et * (ch ? 1.07 : 1)) * sampleRate);
      if (i < n) d[i] += eg * (ch ? -1 : 1);
    }
  }
  let e = 0;
  for (const d of out) for (let i = 0; i < n; i++) e += d[i] * d[i];
  const g = e > 0 ? 1 / Math.sqrt(e / 2) : 1;
  for (const d of out) for (let i = 0; i < n; i++) d[i] *= g;
  return out;
}

/** Decay time (to -60 dB) of an impulse response from its Schroeder backward integral (-5..-25 dB fit). */
export function rt60(ir: Float32Array, sampleRate: number): number {
  const n = ir.length;
  const edc = new Float64Array(n);
  let acc = 0;
  for (let i = n - 1; i >= 0; i--) {
    acc += ir[i] * ir[i];
    edc[i] = acc;
  }
  const total = edc[0] || 1;
  const db = (i: number) => 10 * Math.log10(edc[i] / total + 1e-30);
  let i5 = -1;
  let i25 = -1;
  for (let i = 0; i < n; i++) {
    const v = db(i);
    if (i5 < 0 && v <= -5) i5 = i;
    if (v <= -25) {
      i25 = i;
      break;
    }
  }
  if (i5 < 0 || i25 <= i5) return 0;
  return ((i25 - i5) / sampleRate) * 3; // 20 dB span * 3 = 60 dB
}

export interface FxConfig {
  echo: boolean;
  echoSync: boolean;
  reverb: ReverbPreset;
  studio: boolean;
}

export function fxConfigOf(p: AudioPrefs): FxConfig {
  return { echo: p.echo, echoSync: p.echoSync, reverb: p.reverb, studio: p.studio };
}

const irCache = new WeakMap<BaseAudioContext, Map<string, AudioBuffer>>();
function impulseBuffer(ctx: BaseAudioContext, preset: Exclude<ReverbPreset, "off">): AudioBuffer {
  let m = irCache.get(ctx);
  if (!m) irCache.set(ctx, (m = new Map()));
  let b = m.get(preset);
  if (!b) {
    const [l, r] = makeImpulse(ctx.sampleRate, preset);
    b = ctx.createBuffer(2, l.length, ctx.sampleRate);
    b.copyToChannel(l, 0);
    b.copyToChannel(r, 1);
    m.set(preset, b);
  }
  return b;
}

/**
 * input -> [studio strip | bypass] -> dry + echo send + reverb send -> output.
 * Every node stays connected; settings switch with gains (no graph rebuilds while singing).
 */
export class VoiceFxChain {
  readonly input: GainNode;
  readonly output: GainNode;
  private bypass: GainNode;
  private studioIn: GainNode;
  private studioOut: GainNode;
  private pre: GainNode;
  private echoSend: GainNode;
  private delay: DelayNode;
  private feedback: GainNode;
  private reverbSend: GainNode;
  private convolver: ConvolverNode;
  private nodes: AudioNode[];
  private cfg: FxConfig = { echo: false, echoSync: true, reverb: "off", studio: false };
  private bpm: number | undefined;

  /** `immediate`: set parameters without ramps (offline rendering) */
  constructor(private ctx: BaseAudioContext, private immediate = false) {
    const g = () => ctx.createGain();
    this.input = g();
    this.output = g();
    this.bypass = g();
    this.studioIn = g();
    this.studioOut = g();
    this.pre = g();
    // studio: rumble cut, gentle 3:1 compression, presence + a little air, makeup gain
    const hp = ctx.createBiquadFilter();
    hp.type = "highpass";
    hp.frequency.value = 110;
    hp.Q.value = 0.707;
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -24;
    comp.knee.value = 8;
    comp.ratio.value = 3;
    comp.attack.value = 0.006;
    comp.release.value = 0.16;
    const presence = ctx.createBiquadFilter();
    presence.type = "peaking";
    presence.frequency.value = 3800;
    presence.Q.value = 0.9;
    presence.gain.value = 4;
    const air = ctx.createBiquadFilter();
    air.type = "highshelf";
    air.frequency.value = 9000;
    air.gain.value = 2;
    const makeup = g();
    makeup.gain.value = 1.6;
    this.input.connect(this.bypass).connect(this.pre);
    this.input.connect(this.studioIn).connect(hp).connect(comp).connect(presence).connect(air).connect(makeup).connect(this.studioOut).connect(this.pre);
    // dry
    this.pre.connect(this.output);
    // echo: send -> delay <-> (lowpass -> feedback) ; delay -> out
    this.echoSend = g();
    this.delay = ctx.createDelay(2);
    this.feedback = g();
    const damp = ctx.createBiquadFilter();
    damp.type = "lowpass";
    damp.frequency.value = 3200;
    const echoHp = ctx.createBiquadFilter();
    echoHp.type = "highpass";
    echoHp.frequency.value = 250;
    this.pre.connect(this.echoSend).connect(echoHp).connect(this.delay);
    this.delay.connect(damp).connect(this.feedback).connect(this.delay);
    this.delay.connect(this.output);
    // reverb
    this.reverbSend = g();
    this.convolver = ctx.createConvolver();
    this.convolver.normalize = false;
    this.pre.connect(this.reverbSend).connect(this.convolver).connect(this.output);
    this.nodes = [this.input, this.output, this.bypass, this.studioIn, this.studioOut, this.pre, hp, comp, presence, air, makeup, this.echoSend, this.delay, this.feedback, damp, echoHp, this.reverbSend, this.convolver];
    this.apply(true);
  }

  get config(): FxConfig {
    return this.cfg;
  }

  set(cfg: FxConfig, bpm?: number) {
    const reverbChanged = cfg.reverb !== this.cfg.reverb;
    this.cfg = { ...cfg };
    this.bpm = bpm;
    this.apply(reverbChanged);
  }

  setTempo(bpm: number | undefined) {
    this.bpm = bpm;
    this.apply(false);
  }

  /** current echo time (s) */
  get echoSec(): number {
    return echoDelaySec(this.bpm, this.cfg.echoSync);
  }

  private apply(reverbChanged: boolean) {
    const c = this.cfg;
    const now = this.ctx.currentTime;
    const ramp = (p: AudioParam, v: number) => {
      if (this.immediate || now === 0) p.value = v;
      else p.setTargetAtTime(v, now, 0.03);
    };
    ramp(this.bypass.gain, c.studio ? 0 : 1);
    ramp(this.studioIn.gain, c.studio ? 1 : 0);
    ramp(this.echoSend.gain, c.echo ? 0.38 : 0);
    ramp(this.feedback.gain, c.echo ? 0.34 : 0);
    this.delay.delayTime.value = this.echoSec;
    if (reverbChanged) {
      if (c.reverb !== "off") this.convolver.buffer = impulseBuffer(this.ctx, c.reverb);
    }
    ramp(this.reverbSend.gain, c.reverb !== "off" ? REVERB_SPECS[c.reverb].wet : 0);
  }

  dispose() {
    for (const n of this.nodes) n.disconnect();
  }
}
