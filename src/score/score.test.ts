import { describe, it, expect } from "vitest";
import type { Song, Note, NoteKind, Line } from "../chart/types";
import type { PitchFrame } from "../audio/types";
import {
  createScorer,
  ratingTitle,
  lineRatingLabel,
  pitchError,
  pitchCredit,
  noteProgress,
  type Difficulty,
  type Scorer,
} from "./index";

const HOP = 512 / 44100;

function note(start: number, duration: number, pitch: number, kind: NoteKind = "normal"): Note {
  return { start, duration, pitch, text: "la", kind };
}

function line(notes: Note[]): Line {
  return { notes, start: notes[0].start, end: notes[notes.length - 1].start + notes[notes.length - 1].duration };
}

/** a melody: lines of 4 notes, 0.4s each, 0.1s gaps, 1s between lines */
function melody(nLines = 4, kinds: (i: number) => NoteKind = () => "normal", t0 = 1): Line[] {
  const lines: Line[] = [];
  let t = t0;
  const pitches = [60, 62, 64, 65, 67, 69, 71, 72];
  let k = 0;
  for (let l = 0; l < nLines; l++) {
    const notes: Note[] = [];
    for (let i = 0; i < 4; i++) {
      notes.push(note(t, 0.4, pitches[k % pitches.length], kinds(k)));
      t += 0.5;
      k++;
    }
    lines.push(line(notes));
    t += 1;
  }
  return lines;
}

function song(...tracks: Line[][]): Song {
  return {
    header: { title: "T", artist: "A", bpm: 300, gap: 0 },
    tracks: tracks.map((lines, i) => ({ name: `P${i + 1}`, lines })),
  };
}

type Singer = (t: number) => number | null; // midi or null for silence

function followTrack(lines: Line[], offsetSemis = 0, delay = 0): Singer {
  const notes = lines.flatMap((l) => l.notes);
  return (t) => {
    const tt = t - delay;
    const n = notes.find((n) => tt >= n.start && tt < n.start + n.duration);
    return n ? n.pitch + offsetSemis : null;
  };
}

function run(s: Song, track: number, diff: Difficulty, singer: Singer, opts: { db?: number } = {}): { scorer: Scorer; popups: number } {
  const scorer = createScorer(s, track, diff);
  const end = Math.max(...s.tracks.flatMap((tr) => tr.lines.map((l) => l.end))) + 2;
  let popups = 0;
  for (let t = 0; t < end; t += HOP) {
    const m = singer(t);
    const f: PitchFrame =
      m === null
        ? { t, hz: 0, midi: NaN, clarity: 0, db: opts.db ?? -70 }
        : { t, hz: 440 * 2 ** ((m - 69) / 12), midi: m, clarity: 0.95, db: -20 };
    scorer.push(f);
    if (scorer.tick(t)) popups++;
  }
  return { scorer, popups };
}

describe("pitch helpers", () => {
  it("wraps octave errors", () => {
    expect(pitchError(48, 60)).toBe(0);
    expect(pitchError(73, 60)).toBe(1);
    expect(pitchError(59, 60)).toBe(-1);
    expect(Math.abs(pitchError(66, 60))).toBe(6);
    expect(pitchError(71, 60)).toBe(-1);
  });
  it("smooth credit", () => {
    expect(pitchCredit(0.4, "normal")).toBe(1);
    expect(pitchCredit(1.0, "normal")).toBeCloseTo(0.5);
    expect(pitchCredit(1.5, "normal")).toBe(0);
    expect(pitchCredit(2, "easy")).toBeCloseTo(0.5);
  });
});

describe("scorer", () => {
  const lines = melody();
  const s = song(lines);

  it("perfect singer ~ 10000", () => {
    const { scorer, popups } = run(s, 0, "normal", followTrack(lines));
    const r = scorer.finish();
    expect(r.total).toBeGreaterThanOrEqual(9800);
    expect(r.total).toBeLessThanOrEqual(10000);
    expect(r.lineBonus).toBe(1000);
    expect(r.lines).toHaveLength(4);
    expect(popups).toBe(4);
    expect(r.lines.every((l) => l.rating === "perfect")).toBe(true);
    expect(r.maxCombo).toBe(4);
    expect(r.total % 10).toBe(0);
    expect(ratingTitle(r.total)).toBe("Karaoke Legend");
  });

  it("one octave down ~ 10000", () => {
    const r = run(s, 0, "hard", followTrack(lines, -12)).scorer.finish();
    expect(r.total).toBeGreaterThanOrEqual(9800);
  });

  it("1 semitone flat: high on easy, lower on hard", () => {
    const easy = run(s, 0, "easy", followTrack(lines, -1)).scorer.finish().total;
    const normal = run(s, 0, "normal", followTrack(lines, -1)).scorer.finish().total;
    const hard = run(s, 0, "hard", followTrack(lines, -1)).scorer.finish().total;
    expect(easy).toBeGreaterThanOrEqual(9800);
    expect(normal).toBeLessThan(easy);
    expect(hard).toBeLessThan(normal);
    expect(hard).toBe(0);
  });

  it("silence = 0", () => {
    const r = run(s, 0, "easy", () => null).scorer.finish();
    expect(r.total).toBe(0);
    expect(r.lines.every((l) => l.rating === "miss")).toBe(true);
    expect(r.combo).toBe(0);
    expect(ratingTitle(r.total)).toBe("Tone Deaf");
  });

  it("300 ms late scores lower", () => {
    const onTime = run(s, 0, "normal", followTrack(lines)).scorer.finish().total;
    const late = run(s, 0, "normal", followTrack(lines, 0, 0.3)).scorer.finish().total;
    expect(late).toBeLessThan(onTime - 2000);
    expect(late).toBeGreaterThan(0);
  });

  it("golden notes weigh x2", () => {
    const gl = melody(4, (i) => (i % 4 === 0 ? "golden" : "normal"));
    const gs = song(gl);
    const goldenNotes = gl.flatMap((l) => l.notes).filter((n) => n.kind === "golden");
    // sing only the golden notes
    const sc = run(gs, 0, "normal", (t) => {
      const n = goldenNotes.find((n) => t >= n.start && t < n.start + n.duration);
      return n ? n.pitch : null;
    }).scorer.finish();
    // golden = 2 of 5 weight units per line -> 40% of 9000 notes
    expect(sc.notes).toBeGreaterThan(3400);
    expect(sc.notes).toBeLessThanOrEqual(3600);
  });

  it("rap is timing only", () => {
    const rl = melody(2, () => "rap");
    const rs = song(rl);
    // sing wildly wrong pitches, still full credit
    const r = run(rs, 0, "hard", followTrack(rl, 5)).scorer.finish();
    expect(r.total).toBeGreaterThanOrEqual(9800);
    // loud unvoiced speech also counts
    const notes = rl.flatMap((l) => l.notes);
    const scorer = createScorer(rs, 0, "hard");
    for (let t = 0; t < 10; t += HOP) {
      const inNote = notes.some((n) => t >= n.start && t < n.start + n.duration);
      scorer.push({ t, hz: 0, midi: NaN, clarity: 0.1, db: inNote ? -20 : -70 });
    }
    expect(scorer.finish().total).toBeGreaterThanOrEqual(9800);
  });

  it("freestyle is ignored", () => {
    const fl = melody(4, (i) => (i % 4 === 3 ? "freestyle" : "normal"));
    const fs = song(fl);
    // sing everything except freestyle -> still max
    const notes = fl.flatMap((l) => l.notes).filter((n) => n.kind !== "freestyle");
    const r = run(fs, 0, "normal", (t) => {
      const n = notes.find((n) => t >= n.start && t < n.start + n.duration);
      return n ? n.pitch : null;
    }).scorer.finish();
    expect(r.total).toBeGreaterThanOrEqual(9800);
    // a line made only of freestyle does not get a line result
    const only = song([line([note(1, 1, 60, "freestyle")]), ...melody(1, () => "normal", 3)]);
    const r2 = createScorer(only, 0, "normal").finish();
    expect(r2.lines).toHaveLength(1);
    expect(r2.lines[0].lineIndex).toBe(1);
  });

  it("duet uses trackIndex", () => {
    const p1 = melody(2, () => "normal", 1);
    const p2 = melody(2, () => "normal", 8).map((l) => line(l.notes.map((n) => ({ ...n, pitch: n.pitch + 3 }))));
    const d = song(p1, p2);
    const singP2 = followTrack(p2);
    expect(run(d, 1, "normal", singP2).scorer.finish().total).toBeGreaterThanOrEqual(9800);
    expect(run(d, 0, "normal", singP2).scorer.finish().total).toBe(0);
  });

  it("line bonus forgiveness: ~90% gets full bonus", () => {
    const l = [line([note(1, 1, 60)])];
    const sc = createScorer(song(l), 0, "normal");
    for (let t = 0.9; t < 1.9; t += 0.01) sc.push({ t, hz: 261.6, midi: 60, clarity: 1, db: -20 });
    const r = sc.finish();
    expect(r.lines[0].perfection).toBeGreaterThan(0.89);
    expect(r.lines[0].perfection).toBeLessThan(0.95);
    expect(r.lineBonus).toBe(1000);
    expect(r.lines[0].rating).toBe("great");
  });

  it("live state, tick and noteHit", () => {
    const sc = createScorer(s, 0, "normal");
    const first = lines[0].notes[0];
    sc.push({ t: first.start + 0.01, hz: 261.6, midi: first.pitch, clarity: 1, db: -20 });
    expect(sc.state.onPitch).toBe(true);
    expect(sc.state.lastCredit).toBe(1);
    sc.push({ t: first.start + 0.02, hz: 300, midi: first.pitch + 3, clarity: 1, db: -20 });
    expect(sc.state.onPitch).toBe(false);
    expect(sc.noteHit(first)).toBeGreaterThan(0);
    expect(sc.tick(lines[0].end)).toBeNull();
    const r = sc.tick(lines[0].end + 0.3);
    expect(r?.lineIndex).toBe(0);
    expect(sc.state.lines).toHaveLength(1);
    expect(sc.tick(lines[0].end + 0.4)).toBeNull();
    const prog = noteProgress(sc, s, 0);
    expect(prog.get(first)).toBe(sc.noteHit(first));
  });

  it("tolerates slight disorder and caps per-note credit", () => {
    const l = [line([note(1, 0.2, 60)])];
    const sc = createScorer(song(l), 0, "normal");
    const ts = [1.0, 1.02, 1.01, 1.05, 1.04, 1.1, 1.15, 1.19, 1.19];
    for (const t of ts) sc.push({ t, hz: 261.6, midi: 60, clarity: 1, db: -20 });
    expect(sc.noteHit(l[0].notes[0])).toBeLessThanOrEqual(1);
    // long gaps are capped at 50ms per frame
    const sc2 = createScorer(song(l), 0, "normal");
    sc2.push({ t: 0.5, hz: 0, midi: NaN, clarity: 0, db: -70 });
    sc2.push({ t: 1.1, hz: 261.6, midi: 60, clarity: 1, db: -20 });
    expect(sc2.noteHit(l[0].notes[0])).toBeCloseTo(0.25);
  });

  it("labels and titles", () => {
    expect(lineRatingLabel("perfect")).toBe("Perfect!");
    expect(ratingTitle(2009)).toBe("Tone Deaf");
    expect(ratingTitle(2010)).toBe("Amateur");
    expect(ratingTitle(9009)).toBe("Superstar");
  });
});
