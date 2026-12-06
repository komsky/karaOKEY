import { describe, expect, it } from "vitest";
import type { Line, Note, Song } from "../chart/types";
import {
  applyTaps,
  applyToRepeats,
  changedLines,
  deleteNotes,
  findRepeats,
  History,
  joinNext,
  lineAtTime,
  MIN_DUR,
  moveLineBreak,
  moveNotes,
  nextUncertain,
  resizeNotes,
  setKind,
  setText,
  shiftAll,
  splitNote,
  toggleBreakBefore,
  type EditState,
} from "./model";
import { computeOnsets, computePeaks, snapTo } from "./waveform";

function n(start: number, duration: number, text: string, pitch = 60, confidence?: number): Note {
  return { start, duration, text, pitch, kind: "normal", beat: Math.round(start * 10), beats: 3, confidence };
}
function line(notes: Note[], section?: string): Line {
  return { notes, start: notes[0].start, end: notes[notes.length - 1].start + notes[notes.length - 1].duration, section };
}
function song(): Song {
  return {
    header: { title: "T", artist: "A", bpm: 400, gap: 0 },
    tracks: [
      {
        name: "P1",
        lines: [
          line([n(1, 0.5, "Hel"), n(1.5, 0.5, "lo ", 62, 0.3)], "Chorus"),
          line([n(3, 0.4, "world "), n(3.5, 0.6, "now ", 64)]),
          line([n(6, 0.5, "Hel"), n(6.6, 0.4, "lo ", 61, 0.2)], "Chorus"),
          line([n(9, 0.5, "hel"), n(9.6, 0.4, "lo! ")]),
        ],
      },
    ],
  };
}
const st = (): EditState => ({ song: song(), track: 0, sel: [] });
const N = (s: EditState, l: number, i: number) => s.song.tracks[0].lines[l].notes[i];

describe("move / resize", () => {
  it("moves in time and pitch, marks trusted, does not mutate input", () => {
    const a = st();
    const b = moveNotes(a, [{ line: 1, note: 0 }], 0.1, 2);
    expect(N(b, 1, 0).start).toBeCloseTo(3.1);
    expect(N(b, 1, 0).pitch).toBe(62);
    expect(N(b, 1, 0).confidence).toBe(1);
    expect(N(b, 1, 0).beat).toBeUndefined();
    expect(N(a, 1, 0).start).toBe(3);
    expect(b.song.tracks[0].lines[1].start).toBeCloseTo(3.1);
    expect(b.sel).toEqual([{ line: 1, note: 0 }]);
  });
  it("re-sorts notes inside a line and keeps the selection on the moved note", () => {
    const b = moveNotes(st(), [{ line: 1, note: 0 }], 0.8);
    expect(N(b, 1, 0).text).toBe("now ");
    expect(b.sel).toEqual([{ line: 1, note: 1 }]);
  });
  it("clamps a group at 0 s", () => {
    const b = moveNotes(st(), [{ line: 0, note: 0 }, { line: 0, note: 1 }], -5);
    expect(N(b, 0, 0).start).toBe(0);
    expect(N(b, 0, 1).start).toBeCloseTo(0.5);
  });
  it("resizes start and end edges with a minimum length", () => {
    let b = resizeNotes(st(), [{ line: 1, note: 0 }], "start", 0.1);
    expect(N(b, 1, 0).start).toBeCloseTo(3.1);
    expect(N(b, 1, 0).duration).toBeCloseTo(0.3);
    b = resizeNotes(st(), [{ line: 1, note: 0 }], "end", -1);
    expect(N(b, 1, 0).duration).toBe(MIN_DUR);
    b = resizeNotes(st(), [{ line: 1, note: 0 }], "start", 5);
    expect(N(b, 1, 0).duration).toBeCloseTo(MIN_DUR);
  });
});

describe("split / join / text / kind / delete", () => {
  it("splits at time, right half is a continuation", () => {
    const b = splitNote(st(), { line: 1, note: 0 }, 3.1);
    const l = b.song.tracks[0].lines[1];
    expect(l.notes.length).toBe(3);
    expect(l.notes[0]).toMatchObject({ start: 3, text: "world" });
    expect(l.notes[0].duration).toBeCloseTo(0.1);
    expect(l.notes[1].start).toBeCloseTo(3.1);
    expect(l.notes[1].text).toBe("~ ");
    expect(b.sel.length).toBe(2);
  });
  it("joins with the next note", () => {
    const b = joinNext(st(), { line: 0, note: 0 });
    const l = b.song.tracks[0].lines[0];
    expect(l.notes.length).toBe(1);
    expect(l.notes[0].text).toBe("Hello ");
    expect(l.notes[0].duration).toBeCloseTo(1);
    // split then join restores text
    const c = joinNext(splitNote(st(), { line: 1, note: 0 }), { line: 1, note: 0 });
    expect(N(c, 1, 0).text).toBe("world ");
    expect(N(c, 1, 0).duration).toBeCloseTo(0.4);
  });
  it("join on last note is a no-op", () => {
    const a = st();
    expect(joinNext(a, { line: 0, note: 1 })).toBe(a);
  });
  it("edits text and toggles kinds", () => {
    let b = setText(st(), { line: 1, note: 0 }, "word ");
    expect(N(b, 1, 0).text).toBe("word ");
    b = setKind(b, [{ line: 1, note: 0 }], "golden");
    expect(N(b, 1, 0).kind).toBe("golden");
    b = setKind(b, [{ line: 1, note: 0 }], "golden");
    expect(N(b, 1, 0).kind).toBe("normal");
  });
  it("deletes notes and drops empty lines", () => {
    const b = deleteNotes(st(), [{ line: 1, note: 0 }, { line: 1, note: 1 }]);
    expect(b.song.tracks[0].lines.length).toBe(3);
  });
});

describe("line breaks", () => {
  it("toggles a break before a note (split + merge)", () => {
    const b = toggleBreakBefore(st(), { line: 1, note: 1 });
    expect(b.song.tracks[0].lines.length).toBe(5);
    expect(b.sel).toEqual([{ line: 2, note: 0 }]);
    const c = toggleBreakBefore(b, b.sel[0]);
    expect(c.song.tracks[0].lines.length).toBe(4);
    expect(c.song.tracks[0].lines[1].notes.length).toBe(2);
  });
  it("moves a break by one note", () => {
    const b = moveLineBreak(st(), 1, -1);
    expect(b.song.tracks[0].lines[0].notes.length).toBe(1);
    expect(b.song.tracks[0].lines[1].notes.length).toBe(3);
    expect(b.song.tracks[0].lines[1].start).toBe(1.5);
    const c = moveLineBreak(st(), 1, 1);
    expect(c.song.tracks[0].lines[0].notes.length).toBe(3);
    expect(c.song.tracks[0].lines[0].end).toBeCloseTo(3.4);
  });
});

describe("shift all", () => {
  it("shifts every note and line, clamped at 0", () => {
    const b = shiftAll(st(), 250);
    expect(N(b, 0, 0).start).toBeCloseTo(1.25);
    expect(b.song.tracks[0].lines[3].end).toBeCloseTo(10.25);
    expect(N(b, 0, 0).beat).toBeUndefined();
    const c = shiftAll(st(), -5000);
    expect(N(c, 0, 0).start).toBe(0);
    expect(N(c, 1, 0).start).toBeCloseTo(2);
  });
});

describe("repeated chorus", () => {
  it("finds lines with identical lyrics (case/punct-insensitive)", () => {
    expect(findRepeats(song(), 0, 0)).toEqual([2, 3]);
    expect(findRepeats(song(), 0, 1)).toEqual([]);
  });
  it("copies relative timing and pitch, anchored at each target's first note", () => {
    let a = moveNotes(st(), [{ line: 0, note: 1 }], 0.1, 3); // src: 1.0 & 1.6, pitch 65
    a = applyToRepeats(a, 0);
    expect(N(a, 2, 1).start).toBeCloseTo(6.6);
    expect(N(a, 2, 1).pitch).toBe(65);
    expect(N(a, 3, 0).start).toBe(9);
    expect(N(a, 3, 1).start).toBeCloseTo(9.6);
    expect(N(a, 3, 1).pitch).toBe(65);
    expect(N(a, 2, 1).confidence).toBe(1);
    expect(N(a, 3, 1).text).toBe("lo! ");
  });
});

describe("tap-along", () => {
  it("applies taps in order across lines from the start note", () => {
    const b = applyTaps(st(), { line: 0, note: 1 }, [
      { down: 1.45, up: 1.9 },
      { down: 3.05, up: 3.4 },
      { down: 3.52, up: 3.51 },
    ]);
    expect(N(b, 0, 1).start).toBe(1.45);
    expect(N(b, 0, 1).duration).toBeCloseTo(0.45);
    expect(N(b, 1, 0).start).toBe(3.05);
    expect(N(b, 1, 1).duration).toBe(MIN_DUR);
    expect(N(b, 0, 0).start).toBe(1);
    expect(b.sel).toEqual([{ line: 1, note: 1 }]);
  });
});

describe("navigation", () => {
  it("next uncertain wraps", () => {
    const s = song();
    expect(nextUncertain(s, 0, null)).toEqual({ line: 0, note: 1 });
    expect(nextUncertain(s, 0, { line: 0, note: 1 })).toEqual({ line: 2, note: 1 });
    expect(nextUncertain(s, 0, { line: 2, note: 1 })).toEqual({ line: 0, note: 1 });
  });
  it("line at time", () => {
    const s = song();
    expect(lineAtTime(s, 0, 0)).toBe(0);
    expect(lineAtTime(s, 0, 3.2)).toBe(1);
    expect(lineAtTime(s, 0, 5.8)).toBe(2);
  });
  it("changed lines", () => {
    const a = st();
    const b = moveNotes(a, [{ line: 2, note: 0 }], 0.05);
    expect(changedLines(a.song, b.song, 0)).toEqual([2]);
  });
});

describe("history", () => {
  it("undo / redo unlimited, push clears redo", () => {
    const h = new History(0);
    for (let i = 1; i <= 100; i++) h.push(i);
    for (let i = 0; i < 100; i++) h.undo();
    expect(h.present).toBe(0);
    expect(h.undo()).toBe(false);
    h.redo();
    h.redo();
    expect(h.present).toBe(2);
    h.push(7);
    expect(h.canRedo).toBe(false);
    h.replace(8);
    h.undo();
    expect(h.present).toBe(2);
  });
});

describe("waveform", () => {
  it("peaks + onsets find note starts", () => {
    const sr = 8000;
    const x = new Float32Array(sr * 3);
    for (const t0 of [0.5, 1.2, 2.0]) {
      for (let i = 0; i < sr * 0.3; i++) x[Math.round(t0 * sr) + i] = 0.5 * Math.sin((2 * Math.PI * 220 * i) / sr);
    }
    const p = computePeaks(x, sr);
    expect(p.peak.length).toBe(300);
    const on = computeOnsets(p.rms, p.hop);
    expect(on.length).toBe(3);
    expect(on[0]).toBeCloseTo(0.5, 1);
    expect(snapTo(1.23, on, 0.05)).toBeCloseTo(on[1]);
    expect(snapTo(1.6, on, 0.05)).toBeNull();
  });
});

describe("analysis word confidence", () => {
  it("maps word confidence onto notes and trusts words of edited notes", async () => {
    const { withWordConfidence, trustWords } = await import("./model");
    const s0 = song();
    s0.tracks[0].lines[1].notes.forEach((x) => delete x.confidence);
    const words = [
      { word: "world", start: 3, end: 3.4, confidence: 0.2, line: 1 },
      { word: "now", start: 3.5, end: 4.1, confidence: 0.9, line: 1 },
    ];
    const s1 = withWordConfidence(s0, words);
    expect(s1.tracks[0].lines[1].notes[0].confidence).toBe(0.2);
    expect(s1.tracks[0].lines[1].notes[1].confidence).toBe(0.9);
    const ed = moveNotes({ song: s1, track: 0, sel: [] }, [{ line: 1, note: 0 }], 0.01);
    const a = trustWords({ version: 1, audioHash: "", durationSec: 10, words, sections: [], f0: { hopSec: 0.01, hz: [] }, alignmentSource: "ctc" }, ed.song);
    expect(a.words[0].confidence).toBe(1);
    expect(a.words[1].confidence).toBe(0.9);
  });
});

describe("save resolution", () => {
  it("keeps songs on grid, raises BPM resolution for off-grid edits", async () => {
    const { ensureBeatResolution } = await import("./model");
    const s = song(); // bpm 400 => 37.5 ms beats; all notes at multiples? 1.0 s = 26.67 beats -> off grid
    s.header.bpm = 300; // 50 ms beats: every fixture time is on grid
    expect(ensureBeatResolution(s)).toBe(s);
    const e = moveNotes({ song: s, track: 0, sel: [] }, [{ line: 0, note: 0 }], 0.01).song;
    const r = ensureBeatResolution(e);
    expect(r.header.bpm).toBe(1500);
    const n0 = r.tracks[0].lines[0].notes[0];
    expect(n0.beat! * (60 / (1500 * 4))).toBeCloseTo(1.01, 3);
    const n1 = r.tracks[0].lines[0].notes[1];
    expect(n1.beat).toBe(150); // untouched note maps exactly (old beat 30 * 5)
  });
});

describe("save shows what reloads", () => {
  it("finds an exact finer grid for 10 ms nudges and snapToSaved matches a reload", async () => {
    const { ensureBeatResolution, snapToSaved } = await import("./model");
    const { parseUltraStar, writeUltraStar } = await import("../chart");
    const s = song();
    s.header.bpm = 480; // 31.25 ms beats
    s.header.gap = 0;
    for (const l of s.tracks[0].lines)
      for (const n of l.notes) {
        n.start = Math.round(n.start / 0.03125) * 0.03125;
        n.duration = Math.max(1, Math.round(n.duration / 0.03125)) * 0.03125;
        n.beat = undefined;
        n.beats = undefined;
      }
    const moved = moveNotes({ song: s, track: 0, sel: [] }, [{ line: 0, note: 0 }], 0.02).song;
    const want = moved.tracks[0].lines[0].notes[0].start;
    const out = snapToSaved(ensureBeatResolution(moved));
    const back = parseUltraStar(writeUltraStar(out));
    expect(out.tracks[0].lines[0].notes[0].start).toBeCloseTo(want, 6);
    expect(back.tracks[0].lines[0].notes[0].start).toBeCloseTo(out.tracks[0].lines[0].notes[0].start, 9);
  });
});
