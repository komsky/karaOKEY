import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { createSingCaster, singSongMessage } from "./singalong";
import type { SingAlongMessage } from "../../platform";
import type { SongEntry } from "../../chart/types";

/**
 * The phone page (public/guest.html) is self-contained; its sing-along timing lives in a pure block
 * between `// SINGALONG:BEGIN` and `// SINGALONG:END` that we evaluate here, exactly as shipped.
 */
type Syl = [number, number, string, number];
type Line = [number, number, Syl[]];
interface Hb {
  pos: number;
  playing: boolean;
  rate?: number;
  ts: number;
}
interface KS {
  LINE_HOLD: number;
  createClockSync(n?: number): { add(t0: number, ts: number, t3: number): boolean; synced(): boolean; offset(): number; rtt(): number; toServer(l: number): number; reset(): void };
  songPos(hb: Hb | null, serverMs: number): number;
  createSmoother(snap?: number): { step(target: number, localMs: number, playing: boolean, rate: number): number; reset(): void };
  lineAt(lines: Line[], t: number): number;
  sylAt(line: Line | undefined, t: number): number;
  sylProgress(s: Syl, t: number): number;
}

function loadPhoneModule(): KS {
  const html = readFileSync("public/guest.html", "utf8");
  const m = html.match(/\/\/ SINGALONG:BEGIN[\s\S]*?\/\/ SINGALONG:END/);
  if (!m) throw new Error("public/guest.html has no SINGALONG block");
  const root: { KaraokeySing?: KS } = {};
  new Function("window", m[0])(root);
  return root.KaraokeySing!;
}

const KS = loadPhoneModule();
const LINES: Line[] = [
  [1, 2, [[1, 0.5, "Hel", 0], [1.5, 0.5, "lo ", 1]]],
  [4, 5.5, [[4, 1, "world", 0], [5, 0.5, "!", 2]]],
];

describe("phone sing-along timing (guest.html)", () => {
  it("clock sync keeps the lowest round-trip sample", () => {
    const c = KS.createClockSync(4);
    expect(c.synced()).toBe(false);
    expect(c.toServer(100)).toBe(100);
    // server is 5000 ms ahead; a slow, asymmetric sample gives a worse estimate
    expect(c.add(1000, 6080, 1200)).toBe(true); // rtt 200 -> offset 4980
    expect(c.add(2000, 7010, 2020)).toBe(true); // rtt 20 -> offset 5000
    expect(c.add(3000, 8100, 3150)).toBe(true); // rtt 150
    expect(c.rtt()).toBe(20);
    expect(c.offset()).toBe(5000);
    expect(c.toServer(10_000)).toBe(15_000);
    expect(c.add(10, 5, 5)).toBe(false); // negative rtt
    // old samples fall out of the window
    for (let i = 0; i < 4; i++) c.add(4000 + i * 100, 9000 + i * 100 + 40, 4000 + i * 100 + 60);
    expect(c.rtt()).toBe(60);
    expect(c.offset()).toBe(5010);
  });

  it("interpolates the song position from a heartbeat", () => {
    expect(KS.songPos(null, 0)).toBeNaN();
    const hb = { pos: 10, playing: true, rate: 1, ts: 50_000 };
    expect(KS.songPos(hb, 50_000)).toBe(10);
    expect(KS.songPos(hb, 50_750)).toBeCloseTo(10.75, 6);
    expect(KS.songPos({ ...hb, rate: 0.5 }, 52_000)).toBeCloseTo(11, 6);
    expect(KS.songPos({ ...hb, playing: false }, 99_000)).toBe(10); // paused: frozen
  });

  it("phone and host agree within 100 ms when the phone clock is offset and the link is slow", () => {
    // host/server clock = phone clock + 123456 ms; one-way delay 40 ms each way
    const OFF = 123_456;
    const c = KS.createClockSync();
    for (const t0 of [0, 120, 240, 360]) c.add(t0, t0 + 40 + OFF, t0 + 80 + (t0 === 240 ? 0 : 30)); // jittery returns
    // heartbeat: song at 12.000 s at server time S
    const S = 5_000 + OFF;
    const hb = { pos: 12, playing: true, rate: 1, ts: S };
    for (const dtMs of [0, 250, 499]) {
      const phoneLocal = 5_000 + dtMs;
      const truth = 12 + dtMs / 1000;
      expect(Math.abs(KS.songPos(hb, c.toServer(phoneLocal)) - truth)).toBeLessThan(0.1);
    }
  });

  it("smoother runs at the song rate, eases small corrections and snaps on seeks", () => {
    const s = KS.createSmoother(0.25);
    expect(s.step(5, 0, true, 1)).toBe(5);
    // 100 ms later the target says 5.1: stays put on it
    expect(s.step(5.1, 100, true, 1)).toBeCloseTo(5.1, 6);
    // small correction (+40 ms): eased in, not jumped
    const v = s.step(5.24, 200, true, 1);
    expect(v).toBeGreaterThan(5.2);
    expect(v).toBeLessThan(5.24);
    // seek: snap
    expect(s.step(30, 216, true, 1)).toBe(30);
    // paused: follows the frozen target exactly
    expect(s.step(30.1, 300, false, 1)).toBe(30.1);
    expect(s.step(NaN, 316, true, 1)).toBeNaN();
  });

  it("picks the current line, highlighted syllable and wipe progress", () => {
    expect(KS.lineAt(LINES, -3)).toBe(0); // before the song: the first line, waiting
    expect(KS.lineAt(LINES, 2.1)).toBe(0); // held 0.2 s after its end
    expect(KS.lineAt(LINES, 2.25)).toBe(1); // then the next line shows (upcoming)
    expect(KS.lineAt(LINES, 6)).toBe(2); // done
    expect(KS.sylAt(LINES[0], 0.9)).toBe(-1);
    expect(KS.sylAt(LINES[0], 1.2)).toBe(0);
    expect(KS.sylAt(LINES[0], 1.5)).toBe(1);
    expect(KS.sylAt(LINES[1], 3)).toBe(-1);
    expect(KS.sylAt(undefined, 3)).toBe(-1);
    expect(KS.sylProgress(LINES[0][2][0], 0.5)).toBe(0);
    expect(KS.sylProgress(LINES[0][2][0], 1.25)).toBeCloseTo(0.5, 6);
    expect(KS.sylProgress(LINES[0][2][0], 9)).toBe(1);
    expect(KS.sylProgress([1, 0, "x", 0], 1.01)).toBe(1);
  });
});

const entry = {
  id: "ada-song",
  folder: "/lib/ada",
  status: "ready",
  song: {
    header: { title: "Song", artist: "Ada", bpm: 120, gap: 0 },
    tracks: [
      { name: "P1", lines: [{ start: 1, end: 2, notes: [{ start: 1, duration: 0.5, pitch: 60, text: "Hel", kind: "normal" }, { start: 1.5, duration: 0.5, pitch: 62, text: "~lo ", kind: "golden" }] }] },
      { name: "P2", lines: [{ start: 3, end: 4.0004, notes: [{ start: 3, duration: 1.0004, pitch: 60, text: "Yo", kind: "rap" }] }] },
    ],
  },
} as unknown as SongEntry;
const players = [
  { name: "Ada", color: "#f00", difficulty: "easy", trackIndex: 1 },
  { name: "Bob", color: "#0f0", difficulty: "easy", trackIndex: 1 },
  { name: "Cy", color: "#00f", difficulty: "easy", trackIndex: 0 },
] as never;

describe("host sing-along caster", () => {
  it("encodes the sung tracks once, compactly", () => {
    const m = singSongMessage("k", entry, players);
    expect(m.tracks).toEqual([[[3, 4, [[3, 1, "Yo", 2]]]], [[1, 2, [[1, 0.5, "Hel", 0], [1.5, 0.5, "lo ", 1]]]]]);
    expect(m.players).toEqual([
      { name: "Ada", color: "#f00", track: 0 },
      { name: "Bob", color: "#0f0", track: 0 },
      { name: "Cy", color: "#00f", track: 1 },
    ]);
  });

  it("sends the song once, positions ~2/s and at once on pause / seek, then the end", () => {
    const sent: SingAlongMessage[] = [];
    let wall = 0;
    const c = createSingCaster({ send: (m) => sent.push(m), now: () => wall });
    c.start(7, entry, players);
    expect(sent.map((m) => m.type)).toEqual(["sing-song"]);
    const key = c.key!;
    expect(key).toBe("ada-song#7");
    // ~5 updates/s while playing: only every 500 ms goes out
    const res = (n: number) => [{ total: n }, { total: n }, { total: 0 }] as never;
    for (let i = 0; i <= 10; i++) {
      wall = i * 200;
      c.update(7, { time: i * 0.2, phase: "playing", rate: 1, results: res(i * 10) });
    }
    const pos = sent.filter((m) => m.type === "sing-pos");
    expect(pos.length).toBe(4); // t = 0, 0.6, 1.2, 1.8 (and not 2.0)
    expect(pos[1]).toMatchObject({ key, pos: 0.6, playing: true, rate: 1, phase: "playing", scores: [30, 30, 0] });
    expect(sent.some((m) => m.type === "sing-pos" && "tracks" in m)).toBe(false);
    // pause: immediately
    wall = 2050;
    c.update(7, { time: 2.05, phase: "paused", rate: 1 });
    expect(sent.at(-1)).toMatchObject({ type: "sing-pos", pos: 2.05, playing: false, phase: "paused" });
    // seek while playing: immediately
    c.update(7, { time: 2.05, phase: "playing", rate: 1 });
    const n = sent.length;
    wall = 2100;
    c.update(7, { time: 9, phase: "playing", rate: 1 });
    expect(sent.length).toBe(n + 1);
    expect(sent.at(-1)).toMatchObject({ pos: 9 });
    // other sessions are ignored; the end closes it
    c.update(3, { time: 1, phase: "playing", rate: 1 });
    c.end(3);
    expect(sent.length).toBe(n + 1);
    c.end(7);
    expect(sent.at(-1)).toEqual({ type: "sing-end", key });
    expect(c.key).toBeNull();
  });

  it("'Lyrics on phones' off ends the stream; on resends the song and where it is now", () => {
    const sent: SingAlongMessage[] = [];
    let wall = 0;
    const c = createSingCaster({ send: (m) => sent.push(m), now: () => wall, enabled: false });
    c.start(1, entry, players);
    c.update(1, { time: 0, phase: "playing", rate: 1 });
    expect(sent).toEqual([]);
    wall = 1500;
    c.setEnabled(true);
    expect(sent.map((m) => m.type)).toEqual(["sing-song", "sing-pos"]);
    expect(sent[1]).toMatchObject({ pos: 1.5, playing: true });
    c.setEnabled(false);
    expect(sent.at(-1)).toMatchObject({ type: "sing-end" });
  });
});
