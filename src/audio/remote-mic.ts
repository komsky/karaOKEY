/**
 * "Phone as a mic" (host side). A phone opens the guest server's mic page (public/mic.html), detects pitch
 * itself (pitchy, same gating as ./pitch.ts) and streams `{seq, frames: [{tPhone, hz, clarity, db}]}` batches
 * ~15/s through the platform relay (`platform.phoneMics`: Tauri event `phone-mic` / web BroadcastChannel).
 *
 * - `ClockSync`: NTP-style ping/pong (host sends `mic-ping {t0}`, phone answers `{t0, t1, t2}`), keeps the
 *   recent samples and trusts the lowest round trips: offset = phone clock - host clock (ms).
 * - `FrameInterpolator`: frames on the host clock -> an even ~94/s stream (hop 512 @ 48 kHz, like a local mic),
 *   played out a little behind real time (adaptive jitter buffer) and interpolated between frames; past the
 *   newest frame it holds the last pitch for up to 150 ms (extrapolation), then reports silence.
 * - `createRemoteMic(phoneId)`: a `MicInput` whose frames carry SONG time like a local mic:
 *   `t = songClock() + outputLatency - age - latencyMs` (age = host now - host capture time). `latencyMs` is per
 *   phone (default 250, stored with the engine's per-device latencies under `phone:<id>`; the clap test and
 *   the beep calibration both work through the wrapped engine).
 * - `installPhoneMics(engine, hub)`: wraps the audio engine so `openMic({deviceId: "phone:<id>"})` returns a
 *   remote mic and `listMics()` lists connected phones ("Phone: Anna"). The sing screen, mic pickers and
 *   calibration UI need no changes.
 */
import type { MicDevice, MicInput, PitchFrame } from "./types";
import type { KaraokeAudioEngine } from "./engine";
import { hzToMidi } from "./pitch";
import type { PhoneMicEvent, PhoneMicFrame, PhoneMicHub } from "../platform/types";

export const PHONE_PREFIX = "phone:";
export const PHONE_DEFAULT_LATENCY_MS = 250;
/** host frame spacing (ms): the same ~94 frames/s as a local mic (512 / 48000) */
export const REMOTE_HOP_MS = (512 / 48000) * 1000;
const LATENCY_KEY = "karaokey.micLatencyMs";

export const isPhoneMic = (deviceId?: string | null): deviceId is string => !!deviceId && deviceId.startsWith(PHONE_PREFIX);
export const phoneMicId = (phoneId: string) => PHONE_PREFIX + phoneId;
export const phoneIdOf = (deviceId: string) => deviceId.slice(PHONE_PREFIX.length);

const hostNow = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

/* ------------------------------------------------------------------ clock sync */

export interface ClockSample {
  /** phone - host, ms */
  offset: number;
  /** network round trip without the phone's processing time, ms */
  rtt: number;
  /** host time the pong arrived */
  at: number;
}

/**
 * NTP-style offset estimate between the phone clock and the host clock from ping/pong exchanges.
 * Wi-Fi delay is noisy and often asymmetric for a moment. A sample's offset error is at most rtt/2, so the
 * estimate averages only the samples whose round trip is within 4 ms of the best recent one.
 */
export class ClockSync {
  private samples: ClockSample[] = [];
  constructor(readonly maxSamples = 24) {}

  /** t0 = host send, t1 = phone receive, t2 = phone send, t3 = host receive. Returns the sample, or null if rejected. */
  add(t0: number, t1: number, t2: number, t3: number): ClockSample | null {
    const rtt = t3 - t0 - (t2 - t1);
    if (![t0, t1, t2, t3].every(Number.isFinite) || rtt < 0 || rtt > 3000 || t2 < t1) return null;
    const s = { offset: (t1 - t0 + (t2 - t3)) / 2, rtt, at: t3 };
    this.samples.push(s);
    if (this.samples.length > this.maxSamples) this.samples.shift();
    return s;
  }

  get ready(): boolean {
    return this.samples.length > 0;
  }
  get count(): number {
    return this.samples.length;
  }

  /** phone - host (ms); 0 before the first sample */
  get offset(): number {
    if (!this.samples.length) return 0;
    const min = this.rtt;
    const best = this.samples.filter((s) => s.rtt <= min + 4);
    return best.reduce((a, s) => a + s.offset, 0) / best.length;
  }
  /** lowest recent round trip (ms) */
  get rtt(): number {
    return this.samples.length ? Math.min(...this.samples.map((s) => s.rtt)) : NaN;
  }
  /** median recent round trip (ms): what the singer's Wi-Fi is like */
  get typicalRtt(): number {
    if (!this.samples.length) return NaN;
    const r = this.samples.map((s) => s.rtt).sort((a, b) => a - b);
    return r[r.length >> 1];
  }

  toHost(tPhone: number): number {
    return tPhone - this.offset;
  }
  reset() {
    this.samples = [];
  }
}

/* ------------------------------------------------------------------ interpolation */

/** A phone reading placed on the host clock. */
export interface HostFrame {
  /** host capture time (ms) */
  c: number;
  hz: number;
  midi: number;
  clarity: number;
  db: number;
}

const SILENT_DB = -100;

export interface InterpolatorOptions {
  hopMs?: number;
  /** hold the newest pitch this long past it before reporting silence (ms), default 150 */
  holdMs?: number;
  /** frames further apart than this are not interpolated across (ms), default 120 */
  maxGapMs?: number;
}

/**
 * Even-rate resampler for bursty phone frames: `push()` frames as batches arrive, `drain(until)` returns frames
 * every `hopMs` up to host time `until`. Between two frames: linear in MIDI when both are voiced and close
 * (< 2 semitones), else the nearer frame. After the newest frame: held for `holdMs`, then silence.
 */
export class FrameInterpolator {
  readonly hopMs: number;
  readonly holdMs: number;
  readonly maxGapMs: number;
  private frames: HostFrame[] = [];
  private cursor: number | null = null;
  /** frames that arrived after their time was already played out */
  late = 0;

  constructor(o: InterpolatorOptions = {}) {
    this.hopMs = o.hopMs ?? REMOTE_HOP_MS;
    this.holdMs = o.holdMs ?? 150;
    this.maxGapMs = o.maxGapMs ?? 120;
  }

  push(f: HostFrame) {
    if (this.cursor !== null && f.c <= this.cursor) {
      this.late++;
      return;
    }
    const a = this.frames;
    let i = a.length;
    while (i > 0 && a[i - 1].c > f.c) i--;
    if (i > 0 && a[i - 1].c === f.c) a[i - 1] = f;
    else a.splice(i, 0, f);
  }

  get buffered(): number {
    return this.frames.length;
  }
  get newest(): number | undefined {
    return this.frames.length ? this.frames[this.frames.length - 1].c : undefined;
  }

  /** the reading at host time x */
  sample(x: number): Omit<HostFrame, "c"> {
    const a = this.frames;
    let j = 0;
    while (j < a.length && a[j].c <= x) j++;
    const prev = j > 0 ? a[j - 1] : undefined;
    const next = j < a.length ? a[j] : undefined;
    const silent = { hz: 0, midi: NaN, clarity: 0, db: SILENT_DB };
    if (prev && next && next.c - prev.c <= this.maxGapMs) {
      const w = (x - prev.c) / (next.c - prev.c);
      const voiced = prev.hz > 0 && next.hz > 0;
      if (voiced && Math.abs(prev.midi - next.midi) < 2) {
        const midi = prev.midi + (next.midi - prev.midi) * w;
        return { midi, hz: 440 * Math.pow(2, (midi - 69) / 12), clarity: prev.clarity + (next.clarity - prev.clarity) * w, db: prev.db + (next.db - prev.db) * w };
      }
      const n = w < 0.5 ? prev : next;
      return { hz: n.hz, midi: n.midi, clarity: n.clarity, db: n.db };
    }
    if (prev && x - prev.c <= this.holdMs) return { hz: prev.hz, midi: prev.midi, clarity: prev.clarity, db: prev.db };
    if (next && next.c - x <= this.hopMs) return { hz: next.hz, midi: next.midi, clarity: next.clarity, db: next.db };
    return silent;
  }

  /** frames on the hop grid in (cursor, until]; the first call starts at `until` (no backfill) */
  drain(until: number): HostFrame[] {
    if (this.cursor === null || until - this.cursor > 1000) this.cursor = until - this.hopMs;
    const out: HostFrame[] = [];
    while (this.cursor + this.hopMs <= until + 1e-6) {
      this.cursor += this.hopMs;
      out.push({ c: this.cursor, ...this.sample(this.cursor) });
    }
    // keep one frame at or before the cursor (left neighbour for interpolation)
    const a = this.frames;
    let k = 0;
    while (k + 1 < a.length && a[k + 1].c <= this.cursor) k++;
    if (k > 0) a.splice(0, k);
    return out;
  }

  reset() {
    this.frames = [];
    this.cursor = null;
  }
}

/**
 * Adaptive playout delay: how far behind real time the interpolator plays, so the next batch has usually
 * arrived (batches come every ~66 ms plus Wi-Fi jitter). 95th percentile of recent frame lateness + margin.
 */
export class JitterBuffer {
  private lateness: number[] = [];
  constructor(
    readonly minMs = 40,
    readonly maxMs = 400,
    readonly initialMs = 130,
  ) {}
  /** host arrival time - host capture time of one frame */
  observe(ms: number) {
    if (!Number.isFinite(ms)) return;
    this.lateness.push(ms);
    if (this.lateness.length > 240) this.lateness.shift();
  }
  get delayMs(): number {
    if (this.lateness.length < 12) return this.initialMs;
    const s = [...this.lateness].sort((a, b) => a - b);
    const p95 = s[Math.min(s.length - 1, Math.floor(s.length * 0.95))];
    return Math.max(this.minMs, Math.min(this.maxMs, p95 + 12));
  }
}

/* ------------------------------------------------------------------ phone registry */

export interface PhoneInfo {
  phoneId: string;
  deviceId: string;
  name: string;
  slot: number;
  online: boolean;
  /** lowest recent ping round trip (ms), NaN before sync */
  rttMs: number;
  /** clock sync has at least one sample */
  synced: boolean;
}

type FrameListener = (f: HostFrame, arrival: number) => void;

interface PhoneState {
  phoneId: string;
  name: string;
  slot: number;
  online: boolean;
  sync: ClockSync;
  timer?: ReturnType<typeof setTimeout>;
  pings: Map<number, number>;
  pongs: number;
  frames: Set<FrameListener>;
  framesIn: number;
  batchesIn: number;
}

export interface PhoneStats {
  frames: number;
  batches: number;
  /** phone clock - host clock (ms) */
  offsetMs: number;
  rttMs: number;
  syncSamples: number;
}

export interface PhoneMicsOptions {
  now?: () => number;
  /** steady ping interval (ms), default 2000; the first 6 pings go out 120 ms apart */
  pingMs?: number;
  /** schedule timers (tests pass false and call `ping()` by hand) */
  timers?: boolean;
}

/** All phone mics seen this session: clock sync per phone (pings while online) and frame fan-out. */
export class PhoneMics {
  private phones = new Map<string, PhoneState>();
  private listeners = new Set<(e: PhoneMicEvent, phones: PhoneInfo[]) => void>();
  private seq = 1;
  private off: () => void;
  readonly now: () => number;
  private pingMs: number;
  private timers: boolean;

  constructor(
    readonly hub: PhoneMicHub,
    o: PhoneMicsOptions = {},
  ) {
    this.now = o.now ?? hostNow;
    this.pingMs = o.pingMs ?? 2000;
    this.timers = o.timers ?? true;
    this.off = hub.onEvent((e) => this.handle(e));
  }

  list(): PhoneInfo[] {
    return [...this.phones.values()].map((p) => ({
      phoneId: p.phoneId,
      deviceId: phoneMicId(p.phoneId),
      name: p.name,
      slot: p.slot,
      online: p.online,
      rttMs: p.sync.rtt,
      synced: p.sync.ready,
    }));
  }
  get(phoneId: string): PhoneInfo | undefined {
    return this.list().find((p) => p.phoneId === phoneId);
  }
  sync(phoneId: string): ClockSync | undefined {
    return this.phones.get(phoneId)?.sync;
  }
  /** counters for diagnostics (frames/batches received, clock sync) */
  stats(phoneId: string): PhoneStats | undefined {
    const p = this.phones.get(phoneId);
    return p && { frames: p.framesIn, batches: p.batchesIn, offsetMs: p.sync.offset, rttMs: p.sync.typicalRtt, syncSamples: p.sync.count };
  }

  /** join / leave / sync updates (not frames) */
  subscribe(fn: (e: PhoneMicEvent, phones: PhoneInfo[]) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** frames of one phone, on the host clock, as they arrive */
  onFrames(phoneId: string, fn: FrameListener): () => void {
    const p = this.state(phoneId);
    p.frames.add(fn);
    return () => p.frames.delete(fn);
  }

  private state(phoneId: string): PhoneState {
    let p = this.phones.get(phoneId);
    if (!p) {
      p = { phoneId, name: "Phone", slot: -1, online: false, sync: new ClockSync(), pings: new Map(), pongs: 0, frames: new Set(), framesIn: 0, batchesIn: 0 };
      this.phones.set(phoneId, p);
    }
    return p;
  }

  /** send one clock-sync ping now */
  ping(phoneId: string) {
    const p = this.phones.get(phoneId);
    if (!p) return;
    const id = this.seq++;
    const t0 = this.now();
    p.pings.set(id, t0);
    if (p.pings.size > 32) p.pings.delete(p.pings.keys().next().value!);
    void this.hub.send(phoneId, { type: "mic-ping", id, t0 });
  }

  private schedule(p: PhoneState, n: number) {
    if (!this.timers || !p.online) return;
    clearTimeout(p.timer);
    p.timer = setTimeout(
      () => {
        if (!p.online) return;
        this.ping(p.phoneId);
        this.schedule(p, n + 1);
      },
      n < 6 ? 120 : this.pingMs,
    );
  }

  private notify(e: PhoneMicEvent) {
    const all = this.list();
    this.listeners.forEach((f) => f(e, all));
  }

  handle(e: PhoneMicEvent) {
    const arrival = this.now();
    switch (e.type) {
      case "join": {
        // phones repeat mic-hello as a heartbeat: only a new / changed join is news
        const p = this.state(e.phoneId);
        const changed = !p.online || p.name !== e.name || p.slot !== e.slot;
        const wasOnline = p.online;
        p.name = e.name;
        p.slot = e.slot;
        p.online = true;
        if (!wasOnline) {
          this.ping(p.phoneId);
          this.schedule(p, 1);
        }
        if (changed) this.notify(e);
        return;
      }
      case "leave": {
        const p = this.phones.get(e.phoneId);
        if (!p) return;
        p.online = false;
        clearTimeout(p.timer);
        this.notify(e);
        return;
      }
      case "pong": {
        const p = this.phones.get(e.phoneId);
        if (!p) return;
        // trust our own send time when we still have it (t0 is echoed by the phone)
        const t0 = p.pings.get(e.id) ?? e.t0;
        p.pings.delete(e.id);
        if (!p.sync.add(t0, e.t1, e.t2, arrival)) return;
        p.pongs++;
        if (p.pongs <= 2 || p.pongs % 3 === 0) {
          void this.hub.send(p.phoneId, { type: "mic-status", rttMs: Math.round(p.sync.typicalRtt) });
          this.notify(e);
        }
        return;
      }
      case "frames": {
        const p = this.phones.get(e.phoneId);
        if (!p) return;
        p.framesIn += e.frames.length;
        p.batchesIn++;
        if (!p.sync.ready || !p.frames.size) return;
        for (const f of e.frames) p.frames.forEach((fn) => fn(toHostFrame(f, p.sync), arrival));
        return;
      }
    }
  }

  dispose() {
    this.off();
    for (const p of this.phones.values()) clearTimeout(p.timer);
    this.listeners.clear();
  }
}

export function toHostFrame(f: PhoneMicFrame, sync: ClockSync): HostFrame {
  const hz = f.hz > 0 && Number.isFinite(f.hz) ? f.hz : 0;
  return { c: sync.toHost(f.tPhone), hz, midi: hzToMidi(hz), clarity: f.clarity, db: Number.isFinite(f.db) ? f.db : SILENT_DB };
}

/* ------------------------------------------------------------------ MicInput */

export interface RemoteMicOptions {
  /** current SONG time as heard (s), like AudioEngine.openMic's songClock */
  songClock?: () => number;
  /** output latency (s) added back like the local mic does (engine.outputLatency) */
  outputLatency?: () => number;
  latencyMs?: number;
  /** persist latency changes (engine.setLatency) */
  onLatency?: (ms: number) => void;
  /** registry to read frames from (default: the one installPhoneMics created) */
  phones?: PhoneMics;
  /** emit on a timer (default true); tests call pump() */
  autoStart?: boolean;
  interpolator?: InterpolatorOptions;
}

export interface RemoteMicInput extends MicInput {
  readonly phoneId: string;
  /** emit every frame due at host time `now` (default: now) */
  pump(now?: number): void;
  /** current playout delay behind real time (ms) */
  readonly playoutDelayMs: number;
}

let installed: PhoneMics | null = null;

/** A MicInput fed by a phone. Frames are interpolated between batches and carry song time like a local mic. */
export function createRemoteMic(phoneId: string, opts: RemoteMicOptions = {}): RemoteMicInput {
  const phones = opts.phones ?? installed;
  if (!phones) throw new Error("Phone mics are not available");
  const deviceId = phoneMicId(phoneId);
  const songClock = opts.songClock ?? (() => phones.now() / 1000);
  const outLat = opts.outputLatency ?? (() => 0);
  let latencyMs = opts.latencyMs ?? PHONE_DEFAULT_LATENCY_MS;
  const interp = new FrameInterpolator(opts.interpolator);
  const jitter = new JitterBuffer();
  const listeners = new Set<(f: PitchFrame) => void>();
  const off = phones.onFrames(phoneId, (f, arrival) => {
    jitter.observe(arrival - f.c);
    interp.push(f);
  });
  let stopped = false;

  const pump = (now = phones.now()) => {
    if (stopped) return;
    const due = interp.drain(now - jitter.delayMs);
    if (!due.length || !listeners.size) return;
    const song = songClock() + outLat();
    for (const h of due) {
      const f: PitchFrame = { t: song - (now - h.c) / 1000 - latencyMs / 1000, hz: h.hz, midi: h.midi, clarity: h.clarity, db: h.db };
      for (const cb of listeners) cb(f);
    }
  };
  const timer = (opts.autoStart ?? true) ? setInterval(() => pump(), 8) : undefined;

  return {
    phoneId,
    deviceId,
    channel: 0,
    get latencyMs() {
      return latencyMs;
    },
    set latencyMs(v: number) {
      latencyMs = v;
      opts.onLatency?.(v);
    },
    get playoutDelayMs() {
      return jitter.delayMs;
    },
    onFrame(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    pump,
    stop() {
      if (stopped) return;
      stopped = true;
      if (timer) clearInterval(timer);
      off();
      listeners.clear();
    },
  };
}

/* ------------------------------------------------------------------ engine wiring */

function storedLatency(deviceId: string): number | undefined {
  try {
    const v = (JSON.parse(globalThis.localStorage?.getItem(LATENCY_KEY) || "{}") || {})[deviceId];
    return typeof v === "number" && Number.isFinite(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

/** Phone mic label for pickers. */
export const phoneLabel = (p: Pick<PhoneInfo, "name" | "online">) => `Phone: ${p.name}${p.online ? "" : " (away)"}`;

/**
 * Hook phone mics into the audio engine (once): `openMic`/`calibrateLatency`/`getLatency` understand
 * `phone:<id>` device ids and `listMics()` appends known phones. Fires a `devicechange` event on
 * `navigator.mediaDevices` when phones come and go so open mic pickers refresh.
 */
export function installPhoneMics(engine: KaraokeAudioEngine, hub: PhoneMicHub | undefined, o: PhoneMicsOptions = {}): PhoneMics | null {
  if (installed) return installed;
  if (!hub) return null;
  const phones = new PhoneMics(hub, o);
  installed = phones;
  const e = engine as KaraokeAudioEngine & { outputLatency?: () => number; __phoneMics?: boolean };
  if (e.__phoneMics) return phones;
  e.__phoneMics = true;

  const openMic = engine.openMic.bind(engine);
  const listMics = engine.listMics.bind(engine);
  const getLatency = engine.getLatency.bind(engine);
  const calibrate = engine.calibrateLatency.bind(engine);

  engine.getLatency = (deviceId: string) => (isPhoneMic(deviceId) ? (storedLatency(deviceId) ?? PHONE_DEFAULT_LATENCY_MS) : getLatency(deviceId));
  engine.openMic = async (opts) => {
    if (!isPhoneMic(opts.deviceId)) return openMic(opts);
    const deviceId = opts.deviceId;
    return createRemoteMic(phoneIdOf(deviceId), {
      phones,
      songClock: opts.songClock,
      outputLatency: () => e.outputLatency?.() ?? 0,
      latencyMs: engine.getLatency(deviceId),
      onLatency: (ms) => engine.setLatency(deviceId, ms),
    });
  };
  engine.listMics = async (): Promise<MicDevice[]> => {
    const local = await listMics().catch(() => [] as MicDevice[]);
    return [...local, ...phones.list().map((p) => ({ deviceId: p.deviceId, label: phoneLabel(p) }))];
  };
  engine.calibrateLatency = async (deviceId?: string) => {
    if (!isPhoneMic(deviceId)) return calibrate(deviceId);
    const ms = await calibratePhoneLatency(engine, deviceId);
    if (ms !== null) engine.setLatency(deviceId, ms);
    return ms;
  };

  phones.subscribe((ev) => {
    if (ev.type !== "join" && ev.type !== "leave") return;
    try {
      navigator.mediaDevices?.dispatchEvent?.(new Event("devicechange"));
    } catch {
      /* no mediaDevices (tests) */
    }
  });
  return phones;
}

/** The registry `installPhoneMics` created (null before / without a hub). */
export function phoneMics(): PhoneMics | null {
  return installed;
}

/** test helper */
export function _resetPhoneMicsForTests() {
  installed?.dispose();
  installed = null;
}

/**
 * Beep calibration for a phone: 5 beeps through the speakers, find each one in the phone's level stream
 * (frames carry ctx-clock capture times), median delay = round trip incl. Wi-Fi clock error. null if unheard.
 */
export async function calibratePhoneLatency(engine: KaraokeAudioEngine, deviceId: string): Promise<number | null> {
  const ctx = engine.ctx;
  await engine.resume().catch(() => undefined);
  const e = engine as KaraokeAudioEngine & { outputLatency?: () => number };
  const out = e.outputLatency?.() ?? 0;
  const mic = createRemoteMic(phoneIdOf(deviceId), { songClock: () => ctx.currentTime - out, outputLatency: () => out, latencyMs: 0 });
  const frames: { c: number; db: number }[] = [];
  const un = mic.onFrame((f) => frames.push({ c: f.t, db: f.db }));
  const gain = ctx.createGain();
  gain.connect(ctx.destination);
  const N = 5;
  const SPACING = 0.8;
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  try {
    await sleep(500);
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
      g.gain.linearRampToValueAtTime(0.8, Ti + 0.002);
      g.gain.setValueAtTime(0.8, Ti + 0.08);
      g.gain.linearRampToValueAtTime(0, Ti + 0.09);
      osc.connect(g).connect(gain);
      osc.start(Ti - 0.01);
      osc.stop(Ti + 0.12);
    }
    const endAt = T0 + N * SPACING + 0.6;
    while (ctx.currentTime < endAt) await sleep(50);
    return detectBeepDelays(frames, times, SPACING - 0.1);
  } finally {
    un();
    mic.stop();
    gain.disconnect();
  }
}

/** Median delay (ms) from each beep time to the first loud frame after it; null when fewer than 3 beeps are found. */
export function detectBeepDelays(frames: { c: number; db: number }[], beeps: number[], window: number): number | null {
  const before = frames.filter((f) => f.c < beeps[0] - 0.05).map((f) => f.db);
  const floor = before.length ? before.sort((a, b) => a - b)[before.length >> 1] : -80;
  const thr = Math.max(floor + 15, -55);
  const d: number[] = [];
  for (const T of beeps) {
    const hit = frames.find((f) => f.c >= T - 0.02 && f.c < T + window && f.db >= thr);
    if (hit) d.push((hit.c - T) * 1000);
  }
  if (d.length < 3) return null;
  d.sort((a, b) => a - b);
  return d[d.length >> 1];
}
