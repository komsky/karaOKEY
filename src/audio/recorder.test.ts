import { describe, expect, it } from "vitest";
import { TakeBuffer, bestMomentWindow, ctxToSongTime, encodeWav, mixLevels, overlayStart, synthTake, takePeak, takeToFloat, voiceGain } from "./recorder";
import { muxWebmOpus, opusHead } from "./webm";

const SR = 48000;
const ramp = (n: number, v = 0.5) => new Float32Array(n).fill(v);

describe("ctxToSongTime", () => {
  it("matches the pitch-frame formula: heard time + output latency - age - mic latency", () => {
    // song heard at 10 s, output latency 40 ms, sample captured 100 ms ago, mic round trip 150 ms
    expect(ctxToSongTime(4.9, 5.0, 10, 0.04, 150)).toBeCloseTo(10 + 0.04 - 0.1 - 0.15, 9);
  });
  it("zero latencies: an event now is the heard time now", () => {
    expect(ctxToSongTime(3, 3, 7.5, 0, 0)).toBe(7.5);
  });
});

describe("TakeBuffer", () => {
  it("glues jittery consecutive chunks without gaps or overlaps", () => {
    const b = new TakeBuffer(SR, 60);
    const hop = 2048;
    let t = 1.0;
    for (let i = 0; i < 50; i++) {
      const jitter = ((i * 7919) % 11) / 1000 - 0.005; // +-5 ms
      b.write(t + jitter, ramp(hop, 0.25));
      t += hop / SR;
    }
    const take = b.take()!;
    expect(take.t0).toBeCloseTo(1.0 + (0 - 0.005), 2);
    expect(take.samples.length).toBe(50 * hop); // contiguous: no gaps from jitter
    expect(Math.min(...take.samples.slice(0, 50 * hop))).toBeGreaterThan(8000);
  });

  it("a real jump (seek) is placed by its own time and leaves silence in between", () => {
    const b = new TakeBuffer(SR, 60);
    b.write(0, ramp(SR / 10));
    b.write(2, ramp(SR / 10));
    const take = b.take()!;
    expect(take.t0).toBe(0);
    expect(take.samples.length).toBe(2 * SR + SR / 10);
    expect(take.samples[SR]).toBe(0);
    expect(take.samples[2 * SR + 10]).toBeGreaterThan(0);
  });

  it("drops samples before song time 0 and after maxSec (memory bound)", () => {
    const b = new TakeBuffer(SR, 1);
    b.write(-0.05, ramp(SR / 10));
    expect(b.take()!.t0).toBe(0);
    expect(b.take()!.samples.length).toBe(SR / 10 - SR / 20);
    b.write(0.95, ramp(SR / 5));
    expect(b.take()!.samples.length).toBe(SR); // capped at 1 s
    expect(b.bytes).toBeLessThanOrEqual(10 * SR * 2);
  });

  it("5-minute song stays around 29 MB of 16-bit blocks", () => {
    const b = new TakeBuffer(SR, 15 * 60);
    const hop = new Float32Array(SR);
    for (let s = 0; s < 300; s++) b.write(s, hop);
    expect(b.seconds).toBeCloseTo(300, 3);
    expect(b.bytes).toBe(30 * 10 * SR * 2);
  });

  it("breakChain re-anchors after a pause", () => {
    const b = new TakeBuffer(SR, 60);
    b.write(1, ramp(1000));
    b.breakChain();
    expect(b.placeIndex(1 + 1000 / SR + 0.01)).toBe(Math.round((1 + 1000 / SR + 0.01) * SR));
  });
});

describe("overlayStart", () => {
  it("voice starting after the playback start is delayed", () => {
    expect(overlayStart(12.5, 10)).toEqual({ when: 2.5, offset: 0 });
  });
  it("voice that already started is entered at an offset", () => {
    const r = overlayStart(3, 10);
    expect(r.when).toBe(0);
    expect(r.offset).toBe(7);
  });
});

describe("takeToFloat", () => {
  it("cuts a song-time window and reports its start", () => {
    const samples = new Int16Array(SR * 4).fill(16384);
    const w = takeToFloat({ sampleRate: SR, t0: 1, samples }, 2, 3);
    expect(w.t0).toBeCloseTo(2, 9);
    expect(w.data.length).toBe(SR);
    expect(w.data[0]).toBeCloseTo(0.5, 3);
  });
  it("window outside the take is empty", () => {
    expect(takeToFloat({ sampleRate: SR, t0: 1, samples: new Int16Array(10) }, 5, 6).data.length).toBe(0);
  });
});

describe("mix math", () => {
  it("voiceGain normalises quiet voices, caps the boost, tames loud ones", () => {
    expect(voiceGain(0.063)).toBeCloseTo(10, 5);
    expect(voiceGain(0.001)).toBe(16);
    expect(voiceGain(0.9)).toBeLessThan(1);
    expect(voiceGain(0)).toBe(1);
  });
  it("mixLevels leaves headroom for every extra voice", () => {
    const one = mixLevels(1);
    const two = mixLevels(2);
    expect(one.backing + one.voice).toBeLessThan(1.6);
    expect(two.voice).toBeLessThan(one.voice);
    expect(mixLevels(0).voice).toBe(0);
  });
  it("takePeak", () => {
    expect(takePeak({ sampleRate: SR, t0: 0, samples: Int16Array.from([0, -16384, 100]) })).toBeCloseTo(0.5, 5);
  });
});

describe("bestMomentWindow", () => {
  const times = [
    { start: 5, end: 9 },
    { start: 20, end: 24 },
    { start: 50, end: 53 },
  ];
  const lt = (i: number) => times[i];
  it("centres a ~15 s window on the best line", () => {
    const w = bestMomentWindow(
      [
        { lineIndex: 0, perfection: 0.5 },
        { lineIndex: 1, perfection: 0.95 },
        { lineIndex: 2, perfection: 0.7 },
      ],
      lt,
      60,
    )!;
    expect(w.lineIndex).toBe(1);
    expect(w.to - w.from).toBeCloseTo(15, 6);
    expect(w.from).toBeLessThanOrEqual(20);
    expect(w.to).toBeGreaterThanOrEqual(24);
    expect((w.from + w.to) / 2).toBeCloseTo(22, 6);
  });
  it("clamps at the song edges", () => {
    const w = bestMomentWindow([{ lineIndex: 0, perfection: 1 }], lt, 60)!;
    expect(w.from).toBe(0);
    expect(w.to).toBe(15);
    const e = bestMomentWindow([{ lineIndex: 2, perfection: 1 }], lt, 55)!;
    expect(e.to).toBe(55);
    expect(e.from).toBe(40);
  });
  it("ties go to the line worth more points; no lines -> null", () => {
    const w = bestMomentWindow(
      [
        { lineIndex: 0, perfection: 1, score: 100 },
        { lineIndex: 2, perfection: 1, score: 300 },
      ],
      lt,
      60,
    )!;
    expect(w.lineIndex).toBe(2);
    expect(bestMomentWindow([], lt, 60)).toBeNull();
  });
});

describe("synthTake", () => {
  it("hums on voiced frames, aligned to frame time", () => {
    const frames = Array.from({ length: 100 }, (_, i) => ({ t: 2 + i * 0.0116, hz: 220, midi: 57, clarity: 0.9, db: -20 }));
    const take = synthTake(frames, 8000)!;
    expect(take.t0).toBe(2);
    expect(takePeak(take)).toBeGreaterThan(0.1);
  });
  it("silence when nothing was voiced", () => {
    const frames = Array.from({ length: 50 }, (_, i) => ({ t: i * 0.01, hz: 0, midi: NaN, clarity: 0, db: -80 }));
    expect(takePeak(synthTake(frames, 8000)!)).toBe(0);
  });
});

describe("encoders", () => {
  it("WAV header + interleaving", () => {
    const wav = encodeWav([Float32Array.from([0.5, -0.5]), Float32Array.from([1, 0])], 44100);
    const v = new DataView(wav);
    expect(String.fromCharCode(v.getUint8(0), v.getUint8(1), v.getUint8(2), v.getUint8(3))).toBe("RIFF");
    expect(v.getUint16(22, true)).toBe(2);
    expect(v.getUint32(24, true)).toBe(44100);
    expect(v.getUint32(40, true)).toBe(8);
    expect(v.getInt16(44, true)).toBe(Math.round(0.5 * 32767));
    expect(v.getInt16(46, true)).toBe(32767);
    expect(v.getInt16(48, true)).toBe(Math.round(-0.5 * 32767));
  });
  it("WebM muxer: EBML header, Opus codec, clusters every ~5 s", () => {
    const packets = Array.from({ length: 600 }, (_, i) => ({ timestamp: i * 20000, data: new Uint8Array([0xfc, i & 0xff]) }));
    const out = muxWebmOpus(packets, { channels: 1, sampleRate: 48000, head: opusHead(1, 48000) });
    expect([...out.slice(0, 4)]).toEqual([0x1a, 0x45, 0xdf, 0xa3]);
    const text = new TextDecoder("latin1").decode(out);
    expect(text).toContain("webm");
    expect(text).toContain("A_OPUS");
    expect(text).toContain("OpusHead");
    // 12 s of packets -> 3 clusters (0-5, 5-10, 10-12)
    let clusters = 0;
    for (let i = 0; i + 3 < out.length; i++) if (out[i] === 0x1f && out[i + 1] === 0x43 && out[i + 2] === 0xb6 && out[i + 3] === 0x75) clusters++;
    expect(clusters).toBe(3);
  });
});
