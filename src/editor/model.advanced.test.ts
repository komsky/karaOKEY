import { describe, expect, it } from "vitest";
import type { Line, Note, Song } from "../chart/types";
import { parseUltraStar, writeUltraStar } from "../chart";
import {
  acceptNotes,
  copyLinesToTrack,
  moveLine,
  nearestOctave,
  otherTrack,
  pitchFromF0,
  reviewProgress,
  reviewQueue,
  reviewWindow,
  snapPitchToF0,
  snapStartsToOnsets,
  stretchLine,
  switchTrack,
  type EditState,
} from "./model";

function n(start: number, duration: number, text: string, pitch = 60, confidence?: number): Note {
  return { start, duration, text, pitch, kind: "normal", confidence };
}
function line(notes: Note[]): Line {
  return { notes, start: notes[0].start, end: notes[notes.length - 1].start + notes[notes.length - 1].duration };
}
function song(): Song {
  return {
    header: { title: "T", artist: "A", bpm: 400, gap: 0 },
    tracks: [
      {
        name: "P1",
        lines: [
          line([n(1, 0.5, "Hel"), n(1.5, 0.5, "lo ", 62, 0.3)]),
          line([n(3, 0.4, "world "), n(3.5, 0.5, "now ", 64)]),
          line([n(6, 0.5, "Hel", 60, 0.2), n(6.6, 0.4, "lo ", 61, 0.2)]),
        ],
      },
    ],
  };
}
const st = (): EditState => ({ song: song(), track: 0, sel: [] });
const L = (s: EditState, l: number, t = 0) => s.song.tracks[t].lines[l];

describe("moveLine", () => {
  it("moves every note of the line, keeps rhythm and selection, does not mutate", () => {
    const a = { ...st(), sel: [{ line: 1, note: 1 }] };
    const b = moveLine(a, 1, 0.25);
    expect(L(b, 1).notes.map((x) => x.start)).toEqual([3.25, 3.75]);
    expect(L(b, 1).start).toBeCloseTo(3.25);
    expect(L(b, 1).end).toBeCloseTo(4.25);
    expect(L(b, 1).notes[0].confidence).toBe(1);
    expect(b.sel).toEqual([{ line: 1, note: 1 }]);
    expect(L(a, 1).start).toBe(3);
  });
  it("clamps at 0 s and re-orders lines moved past a neighbour", () => {
    expect(L(moveLine(st(), 0, -5), 0).start).toBe(0);
    const b = moveLine({ ...st(), sel: [{ line: 1, note: 0 }] }, 1, 4);
    expect(b.song.tracks[0].lines.map((l) => l.notes[0].text)).toEqual(["Hel", "Hel", "world "]);
    expect(b.sel).toEqual([{ line: 2, note: 0 }]);
  });
  it("no-op returns the same state", () => {
    const a = st();
    expect(moveLine(a, 1, 0)).toBe(a);
    expect(moveLine(a, 9, 1)).toBe(a);
  });
});

describe("stretchLine", () => {
  it("maps note starts and ends proportionally onto the new span", () => {
    const b = stretchLine(st(), 1, 3, 5); // 1 s span -> 2 s
    const ns = L(b, 1).notes;
    expect(ns[0].start).toBeCloseTo(3);
    expect(ns[0].duration).toBeCloseTo(0.8);
    expect(ns[1].start).toBeCloseTo(4);
    expect(ns[1].duration).toBeCloseTo(1);
    expect(L(b, 1).end).toBeCloseTo(5);
  });
  it("compresses from the left edge with the end fixed", () => {
    const b = stretchLine(st(), 1, 3.5, 4);
    const ns = L(b, 1).notes;
    expect(ns[0].start).toBeCloseTo(3.5);
    expect(ns[0].duration).toBeCloseTo(0.2);
    expect(ns[1].start).toBeCloseTo(3.75);
    expect(L(b, 1).end).toBeCloseTo(4);
  });
  it("never collapses below MIN_DUR per note", () => {
    const b = stretchLine(st(), 1, 3, 3);
    expect(L(b, 1).end - L(b, 1).start).toBeGreaterThan(0.05);
  });
});

describe("duets", () => {
  it("otherTrack / switchTrack", () => {
    expect(otherTrack(song(), 0)).toBeNull();
    const a = copyLinesToTrack(st(), [0], 1);
    expect(otherTrack(a.song, 0)).toBe(1);
    expect(otherTrack(a.song, 1)).toBe(0);
    const b = switchTrack({ ...a, sel: [{ line: 0, note: 0 }] }, 1);
    expect(b.track).toBe(1);
    expect(b.sel).toEqual([]);
    expect(switchTrack(b, 5)).toBe(b);
  });
  it("copy to a new P2 makes a duet that round-trips through UltraStar", () => {
    const b = copyLinesToTrack(st(), [1, 0], 1);
    expect(b.song.tracks.length).toBe(2);
    expect(b.song.tracks[1].name).toBe("P2");
    expect(b.song.tracks[1].lines.map((l) => l.start)).toEqual([1, 3]);
    expect(b.song.tracks[1].lines[0].notes).not.toBe(b.song.tracks[0].lines[0].notes);
    const back = parseUltraStar(writeUltraStar(b.song));
    expect(back.tracks.length).toBe(2);
    expect(back.tracks[1].lines.length).toBe(2);
  });
  it("replaces target notes overlapping the copied line", () => {
    let s = copyLinesToTrack(st(), [1], 1);
    s = { ...s, track: 1 };
    // P2 gets a different line at the same place, then P1 copies line 1 again
    s.song.tracks[1].lines[0].notes[0].text = "changed ";
    const c = copyLinesToTrack({ ...s, track: 0 }, [1], 1);
    expect(c.song.tracks[1].lines.length).toBe(1);
    expect(c.song.tracks[1].lines[0].notes[0].text).toBe("world ");
  });
});

describe("snap to melody", () => {
  const curve = (segs: [number, number, number][], hop = 0.01, dur = 8) => {
    const midi = new Float32Array(Math.ceil(dur / hop)).fill(NaN);
    for (const [a, b, m] of segs) for (let i = Math.floor(a / hop); i < b / hop; i++) midi[i] = m;
    return { hop, midi };
  };
  it("pitchFromF0 = median of the voiced middle of the span, null when mostly unvoiced", () => {
    const f = curve([[1, 1.5, 63.2]]);
    expect(pitchFromF0(f, 1, 1.5)).toBeCloseTo(63.2, 4);
    expect(pitchFromF0(f, 2, 2.5)).toBeNull();
    // glide at the start is ignored (outer 15 %)
    const g = curve([[1, 1.06, 50], [1.06, 1.5, 67]]);
    expect(pitchFromF0(g, 1, 1.5)).toBeCloseTo(67, 4);
  });
  it("nearestOctave folds by whole octaves only", () => {
    expect(nearestOctave(72, 61)).toBe(60);
    expect(nearestOctave(55, 66)).toBe(67);
    expect(nearestOctave(62, undefined)).toBe(62);
  });
  it("snaps selected notes, octave-consistent with the previous note, skips unvoiced", () => {
    // "now" really sung at 67, "world" 65, line 2 notes an octave too high in the tracker
    const f = curve([[3, 3.4, 65.1], [3.5, 4, 67], [6, 6.5, 72 + 12], [6.6, 7, 74 + 12]]);
    const refs = [
      { line: 1, note: 0 },
      { line: 1, note: 1 },
      { line: 2, note: 0 },
      { line: 2, note: 1 },
      { line: 0, note: 0 }, // unvoiced -> unchanged
    ];
    const { state, changed } = snapPitchToF0(st(), refs, f);
    expect(L(state, 1).notes.map((x) => x.pitch)).toEqual([65, 67]);
    expect(L(state, 2).notes.map((x) => x.pitch)).toEqual([72, 74]);
    expect(L(state, 0).notes[0].pitch).toBe(60);
    expect(changed).toBe(4);
    expect(L(state, 2).notes[0].confidence).toBe(1);
  });
});

describe("snap timing to onsets", () => {
  it("moves starts to the nearest onset in tolerance, keeps ends", () => {
    const { state, changed } = snapStartsToOnsets(
      st(),
      [{ line: 1, note: 0 }, { line: 1, note: 1 }, { line: 0, note: 0 }],
      [0.5, 2.96, 3.55, 3.6],
      0.08,
    );
    expect(L(state, 1).notes[0].start).toBeCloseTo(2.96);
    expect(L(state, 1).notes[0].duration).toBeCloseTo(0.44);
    expect(L(state, 1).notes[1].start).toBeCloseTo(3.55);
    expect(L(state, 1).notes[1].start + L(state, 1).notes[1].duration).toBeCloseTo(4);
    expect(L(state, 0).notes[0].start).toBe(1); // no onset within 80 ms
    expect(changed).toBe(2);
  });
});

describe("review queue", () => {
  it("lists uncertain notes in order and tracks progress as notes are accepted", () => {
    const a = st();
    const q = reviewQueue(a.song, 0);
    expect(q).toEqual([
      { line: 0, note: 1 },
      { line: 2, note: 0 },
      { line: 2, note: 1 },
    ]);
    expect(reviewProgress(a.song, 0, q.length)).toEqual({ total: 3, done: 0 });
    const b = acceptNotes(a, [q[0]]);
    expect(L(b, 0).notes[1].confidence).toBe(1);
    expect(L(b, 0).notes[1].start).toBe(1.5);
    expect(reviewQueue(b.song, 0).length).toBe(2);
    expect(reviewProgress(b.song, 0, 3)).toEqual({ total: 3, done: 1 });
  });
  it("review window is at least 2 s, centred on the note, never negative", () => {
    const w = reviewWindow(n(5, 0.4, "x"));
    expect(w.end - w.start).toBeCloseTo(2);
    expect((w.start + w.end) / 2).toBeCloseTo(5.2);
    expect(reviewWindow(n(0.1, 0.2, "x")).start).toBe(0);
    expect(reviewWindow(n(3, 3, "x")).end - reviewWindow(n(3, 3, "x")).start).toBeCloseTo(4);
  });
});
