import { afterEach, describe, expect, it } from "vitest";
import {
  ClockSync,
  FrameInterpolator,
  JitterBuffer,
  PhoneMics,
  REMOTE_HOP_MS,
  createRemoteMic,
  detectBeepDelays,
  installPhoneMics,
  _resetPhoneMicsForTests,
  type HostFrame,
} from "./remote-mic";
import { hzToMidi, midiToHz } from "./pitch";
import type { KaraokeAudioEngine } from "./engine";
import type { MicInput, PitchFrame } from "./types";
import type { PhoneMicEvent, PhoneMicFrame, PhoneMicHostMessage, PhoneMicHub } from "../platform/types";

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function fakeHub() {
  const handlers = new Set<(e: PhoneMicEvent) => void>();
  const sent: { phoneId: string; msg: PhoneMicHostMessage }[] = [];
  const hub: PhoneMicHub = {
    async send(phoneId, msg) {
      sent.push({ phoneId, msg });
      return true;
    },
    onEvent(h) {
      handlers.add(h);
      return () => handlers.delete(h);
    },
  };
  return { hub, sent, emit: (e: PhoneMicEvent) => handlers.forEach((h) => h(e)) };
}

const frame = (c: number, hz: number, db = -20): HostFrame => ({ c, hz, midi: hzToMidi(hz), clarity: hz ? 0.95 : 0.2, db });

describe("ClockSync", () => {
  it("finds the phone-host offset from noisy, asymmetric Wi-Fi round trips", () => {
    const OFFSET = 81234.5; // phone clock = host clock + OFFSET
    const r = rng(3);
    const sync = new ClockSync();
    let host = 1000;
    for (let i = 0; i < 24; i++) {
      // mostly bad Wi-Fi (5..80 ms each way, asymmetric), some quick exchanges
      const up = i % 6 === 0 ? 2 + r() * 2 : 5 + r() * 75;
      const down = i % 6 === 0 ? 2 + r() * 2 : 5 + r() * 75;
      const t0 = host;
      const t1 = t0 + up + OFFSET;
      const t2 = t1 + 0.4;
      const t3 = t0 + up + 0.4 + down;
      expect(sync.add(t0, t1, t2, t3)).not.toBeNull();
      host += 2000;
    }
    expect(sync.ready).toBe(true);
    expect(Math.abs(sync.offset - OFFSET)).toBeLessThan(2.5);
    expect(sync.rtt).toBeLessThan(8);
    expect(sync.toHost(OFFSET + 5000)).toBeCloseTo(5000, -1);
  });

  it("ignores impossible samples and keeps a bounded window", () => {
    const sync = new ClockSync(4);
    expect(sync.add(100, 50, 60, 90)).toBeNull(); // negative round trip
    expect(sync.add(100, 50, 40, 140)).toBeNull(); // phone sent before it received
    expect(sync.ready).toBe(false);
    for (let i = 0; i < 10; i++) sync.add(i * 100, i * 100 + 510, i * 100 + 510, i * 100 + 20);
    expect(sync.count).toBe(4);
    expect(sync.offset).toBeCloseTo(500, 6);
    expect(sync.typicalRtt).toBeCloseTo(20, 6);
  });
});

describe("FrameInterpolator", () => {
  it("resamples ~47/s phone frames to the local-mic hop, linear in pitch between voiced frames", () => {
    const it = new FrameInterpolator();
    // glide A3 -> B3 over 10 frames of 21.33 ms
    const step = 1024 / 48;
    for (let i = 0; i <= 10; i++) it.push(frame(1000 + i * step, midiToHz(57 + (2 * i) / 10)));
    it.drain(1000); // start the cursor here
    const out = it.drain(1000 + 10 * step);
    expect(out.length).toBe(Math.floor((10 * step) / REMOTE_HOP_MS));
    for (const f of out) {
      const want = 57 + (2 * (f.c - 1000)) / (10 * step);
      expect(f.midi).toBeCloseTo(want, 3);
      expect(f.hz).toBeCloseTo(midiToHz(want), 1);
    }
    // evenly spaced
    for (let i = 1; i < out.length; i++) expect(out[i].c - out[i - 1].c).toBeCloseTo(REMOTE_HOP_MS, 6);
  });

  it("does not glide across note changes or silence, holds past the newest frame, then goes silent", () => {
    const it = new FrameInterpolator({ holdMs: 150 });
    it.push(frame(0, 220));
    it.push(frame(20, 330)); // a fifth away: nearest frame, no glide
    it.push(frame(40, 0, -70)); // unvoiced
    it.push(frame(60, 330));
    expect(it.sample(8).hz).toBe(220);
    expect(it.sample(12).hz).toBe(330);
    expect(it.sample(25).hz).toBe(330);
    expect(it.sample(35).hz).toBe(0);
    expect(Number.isNaN(it.sample(35).midi)).toBe(true);
    // extrapolation: hold the last pitch for 150 ms
    expect(it.sample(60 + 149).hz).toBe(330);
    const gone = it.sample(60 + 151);
    expect(gone.hz).toBe(0);
    expect(gone.db).toBeLessThan(-90);
  });

  it("counts frames that arrive after their slot was played and resyncs after a stall", () => {
    const it = new FrameInterpolator();
    it.push(frame(100, 220));
    it.drain(100);
    it.drain(200);
    it.push(frame(150, 220)); // already played
    expect(it.late).toBe(1);
    const out = it.drain(5000); // tab was asleep: no 4.8 s burst
    expect(out.length).toBe(1);
  });
});

describe("JitterBuffer", () => {
  it("plays out behind the 95th percentile of lateness, within bounds", () => {
    const j = new JitterBuffer();
    expect(j.delayMs).toBe(130);
    for (let i = 0; i < 100; i++) j.observe(10 + (i % 66)); // batch spread 0..66 ms + 10 ms Wi-Fi
    expect(j.delayMs).toBeGreaterThan(70);
    expect(j.delayMs).toBeLessThan(100);
    for (let i = 0; i < 240; i++) j.observe(2000);
    expect(j.delayMs).toBe(400);
  });
});

describe("createRemoteMic (simulated phone over Wi-Fi)", () => {
  afterEach(() => _resetPhoneMicsForTests());

  /**
   * A phone singing `melody(t)` (Hz at phone-capture host time t ms), pitch frames every 21.33 ms, batches every
   * 66 ms, random Wi-Fi delay; the host answers pings, pumps the mic every 8 ms and the song started at host
   * time SONG0. Returns the frames the host mic emitted.
   */
  function simulate(opts: { seconds: number; latencyMs?: number; melody: (tHost: number) => number; seed?: number }) {
    const OFFSET = -4321.25; // phone clock = host + OFFSET
    const SONG0 = 500; // host ms when the song started
    const r = rng(opts.seed ?? 11);
    let now = 0;
    const { hub, sent, emit } = fakeHub();
    const phones = new PhoneMics(hub, { now: () => now, timers: false });
    const deliveries: { at: number; e: PhoneMicEvent }[] = [];
    const deliver = (at: number, e: PhoneMicEvent) => deliveries.push({ at, e });

    emit({ type: "join", phoneId: "pAnna", name: "Anna", slot: 0 });
    const mic = createRemoteMic("pAnna", { phones, songClock: () => (now - SONG0) / 1000, latencyMs: opts.latencyMs ?? 0, autoStart: false });
    const got: PitchFrame[] = [];
    mic.onFrame((f) => got.push(f));

    const step = 1024 / 48;
    let nextFrame = 0;
    let nextBatch = 66;
    let nextPing = 0;
    let pending: PhoneMicFrame[] = [];
    let seq = 1;
    let handledPings = 0;
    for (now = 0; now <= opts.seconds * 1000; now += 1) {
      // phone side: capture + batch
      while (nextFrame <= now) {
        const hz = opts.melody(nextFrame);
        pending.push({ tPhone: nextFrame + OFFSET, hz, clarity: hz ? 0.96 : 0.1, db: hz ? -18 : -70 });
        nextFrame += step;
      }
      if (now >= nextBatch) {
        deliver(now + 4 + r() * 40, { type: "frames", phoneId: "pAnna", seq: seq++, frames: pending });
        pending = [];
        nextBatch += 66;
      }
      // host pings every 250 ms; the phone answers after a random one-way delay each way
      if (now >= nextPing) {
        phones.ping("pAnna");
        nextPing += 250;
      }
      for (; handledPings < sent.length; handledPings++) {
        const { msg } = sent[handledPings];
        if (msg.type !== "mic-ping") continue;
        const up = 3 + r() * 30;
        const down = 3 + r() * 30;
        const t1 = msg.t0 + up + OFFSET;
        deliver(msg.t0 + up + 0.2 + down, { type: "pong", phoneId: "pAnna", id: msg.id, t0: msg.t0, t1, t2: t1 + 0.2 });
      }
      deliveries.sort((a, b) => a.at - b.at);
      while (deliveries.length && deliveries[0].at <= now) phones.handle(deliveries.shift()!.e);
      if (now % 8 === 0) mic.pump(now);
    }
    mic.stop();
    return { got, mic, SONG0, sync: phones.sync("pAnna")! };
  }

  it("emits an even ~94 frames/s stream whose song times match when the phone heard the note", () => {
    // a two-note melody: A3 for 400 ms, C4 for 400 ms, 200 ms rest, repeat
    const melody = (t: number) => {
      const x = t % 1000;
      return x < 400 ? 220 : x < 800 ? 261.63 : 0;
    };
    const { got, sync, SONG0 } = simulate({ seconds: 4, melody });
    expect(Math.abs(sync.offset - -4321.25)).toBeLessThan(3);
    const frames = got.filter((f) => f.t > 1);
    // rate ~ 48000/512 = 93.75/s
    const span = frames[frames.length - 1].t - frames[0].t;
    expect(frames.length / span).toBeGreaterThan(90);
    expect(frames.length / span).toBeLessThan(97);
    // every frame's pitch is the note the phone heard at that song time (except within 25 ms of a change)
    let checked = 0;
    for (const f of frames) {
      const hostT = f.t * 1000 + SONG0;
      const x = hostT % 1000;
      if ([0, 400, 800, 1000].some((b) => Math.abs(x - b) < 25)) continue;
      const want = melody(hostT);
      if (want) expect(f.hz).toBeCloseTo(want, 0);
      else expect(f.hz).toBe(0);
      checked++;
    }
    expect(checked).toBeGreaterThan(150);
    // frames arrive in song-time order
    for (let i = 1; i < frames.length; i++) expect(frames[i].t).toBeGreaterThan(frames[i - 1].t);
  });

  it("subtracts the per-phone latency (default 250 ms) from song time", () => {
    const melody = (t: number) => (t % 1000 < 500 ? 220 : 0);
    const a = simulate({ seconds: 2, latencyMs: 0, melody, seed: 5 });
    const b = simulate({ seconds: 2, latencyMs: 250, melody, seed: 5 });
    const n = Math.min(a.got.length, b.got.length);
    expect(n).toBeGreaterThan(100);
    for (let i = n - 50; i < n; i++) expect(a.got[i].t - b.got[i].t).toBeCloseTo(0.25, 6);
    const m = createRemoteMic("x", { phones: new PhoneMics(fakeHub().hub, { timers: false }), autoStart: false });
    expect(m.latencyMs).toBe(250);
    m.stop();
  });
});

describe("installPhoneMics", () => {
  afterEach(() => _resetPhoneMicsForTests());

  it("makes phones selectable mics: listMics, openMic('phone:<id>'), default 250 ms latency", async () => {
    const opened: unknown[] = [];
    const latencies: Record<string, number> = {};
    const engine = {
      ctx: {} as AudioContext,
      pitchOptions: {},
      createPlayer: () => {
        throw new Error("no");
      },
      listMics: async () => [{ deviceId: "usb1", label: "USB mic" }],
      openMic: async (o: unknown) => {
        opened.push(o);
        return { deviceId: "usb1" } as MicInput;
      },
      calibrateLatency: async () => 99,
      getLatency: (id: string) => latencies[id] ?? 150,
      setLatency: (id: string, ms: number) => void (latencies[id] = ms),
      setMonitor: () => {},
      resume: async () => {},
      outputLatency: () => 0.02,
    } as unknown as KaraokeAudioEngine;
    const { hub, emit, sent } = fakeHub();
    const phones = installPhoneMics(engine, hub, { timers: false })!;
    expect(installPhoneMics(engine, hub)).toBe(phones);

    emit({ type: "join", phoneId: "pAnna", name: "Anna", slot: -1 });
    expect(sent[0]).toMatchObject({ phoneId: "pAnna", msg: { type: "mic-ping" } });
    expect(await engine.listMics()).toEqual([
      { deviceId: "usb1", label: "USB mic" },
      { deviceId: "phone:pAnna", label: "Phone: Anna" },
    ]);
    emit({ type: "leave", phoneId: "pAnna" });
    expect((await engine.listMics())[1].label).toBe("Phone: Anna (away)");

    expect(engine.getLatency("phone:pAnna")).toBe(250);
    expect(engine.getLatency("usb1")).toBe(150);
    const mic = await engine.openMic({ deviceId: "phone:pAnna", songClock: () => 0 });
    expect(mic.deviceId).toBe("phone:pAnna");
    expect(mic.latencyMs).toBe(250);
    mic.latencyMs = 310;
    expect(latencies["phone:pAnna"]).toBe(310);
    mic.stop();
    await engine.openMic({ deviceId: "usb1", songClock: () => 0 });
    expect(opened).toHaveLength(1);
    expect(await engine.calibrateLatency("usb1")).toBe(99);
  });
});

describe("detectBeepDelays", () => {
  it("measures the delay from each beep to the phone hearing it", () => {
    const beeps = [1, 1.8, 2.6, 3.4, 4.2];
    const frames: { c: number; db: number }[] = [];
    for (let c = 0; c < 5; c += 0.0213) {
      const loud = beeps.some((b) => c >= b + 0.18 && c < b + 0.27);
      frames.push({ c, db: loud ? -22 : -62 });
    }
    const ms = detectBeepDelays(frames, beeps, 0.7)!;
    expect(ms).toBeGreaterThanOrEqual(180);
    expect(ms).toBeLessThan(202);
    expect(detectBeepDelays(frames.map((f) => ({ ...f, db: -62 })), beeps, 0.7)).toBeNull();
  });
});
