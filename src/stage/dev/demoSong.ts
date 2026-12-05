/** DEV fixture: a song built in code (original lyrics) for the harness. */
import type { Line, Note, NoteKind, Song, SongEntry } from "../../chart/types";

// "syl|syl |syl" ; prefix * = golden, ~ = freestyle, ^ = rap. pitches relative to root.
type LineSpec = [string, number[], number?];
const ROOT = 62; // D4

const VERSE: LineSpec[] = [
  ["Neon |rain |on |the |win|dow |pane", [0, 2, 4, 5, 4, 2, 0]],
  ["Ev|ery |heart|beat |calls |your |name", [0, 2, 4, 7, 5, 4, 2]],
  ["Turn |the |lights |down, |*turn |*it |*up", [4, 5, 7, 9, 12, 11, 9]],
  ["We're |not |stop|ping, |~no|~thing's |e|nough", [7, 5, 4, 2, 0, 2, 4, 2]],
];
const CHORUS: LineSpec[] = [
  ["Light |up |the |night, |we're |ne|ver |com|ing |down", [7, 7, 9, 12, 11, 9, 7, 9, 7, 4]],
  ["Hands |up |high, |the |ci|ty's |spin|ning |round", [4, 5, 7, 7, 9, 7, 5, 4, 2]],
  ["*Sing |*it |*loud|*er, |sing |it |out", [12, 11, 12, 14, 12, 9, 7]],
  ["^Ka|^ra|^o|^key |all |night |long", [0, 0, 0, 0, 4, 7, 12]],
];
const BRIDGE: LineSpec[] = [
  ["Mo|ments |like |this |don't |last |for|ev|er", [-3, -1, 0, 2, 4, 2, 0, -1, -3]],
  ["So |hold |on |tight |and |sing |to|ge|ther", [0, 2, 4, 5, 7, 9, 7, 5, 4]],
];

function buildTrack(specs: LineSpec[], startAt: number, pitchShift: number, every = 1): { lines: Line[]; end: number } {
  const lines: Line[] = [];
  let t = startAt;
  specs.forEach((spec, li) => {
    if (li % every !== 0) return;
    const [text, pitches] = spec;
    const syls = text.split("|");
    const notes: Note[] = [];
    syls.forEach((raw, i) => {
      let s = raw;
      let kind: NoteKind = "normal";
      if (s.startsWith("*")) (kind = "golden"), (s = s.slice(1));
      else if (s.startsWith("~")) (kind = "freestyle"), (s = s.slice(1));
      else if (s.startsWith("^")) (kind = "rap"), (s = s.slice(1));
      const last = i === syls.length - 1;
      const dur = last ? 0.95 : s.endsWith(" ") ? 0.38 : 0.26;
      notes.push({ start: t, duration: dur, pitch: ROOT + pitchShift + (pitches[i] ?? 0), text: s, kind });
      t += dur + 0.06;
    });
    lines.push({ notes, start: notes[0].start, end: t - 0.06 });
    t += li % 4 === 3 ? 3.2 : 0.7;
  });
  return { lines, end: t };
}

export function buildDemoSong(duet = false): Song {
  const spec = [...VERSE, ...CHORUS, ...BRIDGE, ...CHORUS];
  const a = buildTrack(spec, 4.5, 0);
  const tracks = [{ name: "P1", lines: a.lines }];
  if (duet) {
    // P2 sings a harmony a third lower, shifted
    const b = buildTrack(spec, 4.5, -4);
    tracks.push({ name: "P2", lines: b.lines });
  }
  return {
    header: { title: "Neon Night (Demo)", artist: "KaraOKEY Band", bpm: 300, gap: 0, version: "1.2.0", end: (a.end + 2) * 1000 },
    tracks,
  };
}

export function buildDemoEntry(duet = false): SongEntry {
  return { id: "demo", folder: "/demo", song: buildDemoSong(duet), status: "ready" };
}
