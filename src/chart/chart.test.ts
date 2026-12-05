import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import path from "node:path";
import {
  allNotes,
  cloneSong,
  decodeText,
  lineText,
  midiToName,
  parseUltraStar,
  quantizeSongToBpm,
  songDuration,
  writeUltraStar,
} from "./index";
import type { Song } from "./types";

const BASIC = [
  "﻿#TITLE:Test Song",
  "#ARTIST:Tester",
  "#MP3:audio.mp3",
  "#BPM:300,5",
  "#GAP:1000",
  "#PREVIEWSTART:12.5",
  "#MYTAG:keep me",
  ": 0 4 0 Hel",
  ": 4 4 2 lo ",
  "* 10 6 4 world",
  "- 18",
  "F 20 4 0 free ",
  "R 26 2 0 rap ",
  "G 30 2 0 gold",
  "E",
  "ignored after E",
].join("\r\n");

function notesOf(song: Song) {
  return song.tracks.map((t) => allNotes(t).map((n) => [n.beat, n.beats, n.pitch, n.text, n.kind]));
}

describe("parseUltraStar", () => {
  it("parses headers, comma bpm, kinds, text spaces", () => {
    const s = parseUltraStar(BASIC);
    expect(s.header.title).toBe("Test Song");
    expect(s.header.audio).toBe("audio.mp3");
    expect(s.header.bpm).toBeCloseTo(300.5);
    expect(s.header.gap).toBe(1000);
    expect(s.header.previewStart).toBe(12.5);
    expect(s.header.extra?.MYTAG).toBe("keep me");
    expect(s.tracks).toHaveLength(1);
    expect(s.tracks[0].lines).toHaveLength(2);
    const n = allNotes(s.tracks[0]);
    expect(n.map((x) => x.kind)).toEqual(["normal", "normal", "golden", "freestyle", "rap", "rapGolden"]);
    expect(n[1].text).toBe("lo ");
    expect(n[0].pitch).toBe(60);
    expect(n[0].start).toBeCloseTo(1.0);
    expect(n[2].start).toBeCloseTo(1 + (10 * 60) / (300.5 * 4));
    expect(lineText(s.tracks[0].lines[0])).toBe("Hello world");
  });

  it("handles relative mode", () => {
    const txt = "#TITLE:R\n#ARTIST:A\n#BPM:200\n#GAP:0\n#RELATIVE:yes\n: 0 2 0 a\n: 2 2 0 b\n- 4 10\n: 0 2 0 c\n- 3\n: 1 1 0 d\nE\n";
    const s = parseUltraStar(txt);
    expect(allNotes(s.tracks[0]).map((n) => n.beat)).toEqual([0, 2, 10, 14]);
    const back = parseUltraStar(writeUltraStar(s));
    expect(notesOf(back)).toEqual(notesOf(s));
    expect(writeUltraStar(s)).not.toContain("RELATIVE");
  });

  it("parses duets with P1/P2 and P3 (both)", () => {
    const txt = "#TITLE:D\n#ARTIST:A\n#BPM:300\n#GAP:0\n#P1:Ann\n#P2:Bob\nP1\n: 0 2 0 a\n- 4\n: 6 2 0 b\nP2\n: 10 2 3 c\nP3\n: 20 2 5 both\nE";
    const s = parseUltraStar(txt);
    expect(s.tracks.map((t) => t.name)).toEqual(["Ann", "Bob"]);
    expect(s.tracks[0].lines).toHaveLength(2);
    expect(allNotes(s.tracks[1]).map((n) => n.text)).toEqual(["c", "both"]);
    const back = parseUltraStar(writeUltraStar(s));
    expect(back.tracks.map((t) => t.name)).toEqual(["Ann", "Bob"]);
    expect(notesOf(back)).toEqual(notesOf(s));
  });

  it("decodes latin-1 and utf-8 with BOM", () => {
    const latin = new Uint8Array([0x23, 0x54, 0x3a, 0xe9]); // "#T:é" in cp1252
    expect(decodeText(latin.buffer)).toBe("#T:é");
    const utf = new TextEncoder().encode("﻿żółw");
    expect(decodeText(utf.buffer as ArrayBuffer)).toBe("żółw");
  });
});

describe("writeUltraStar", () => {
  it("round-trips losslessly", () => {
    const s = parseUltraStar(BASIC);
    const out = writeUltraStar(s);
    expect(out.startsWith("#VERSION:1.2.0")).toBe(true);
    expect(out).toContain("#MYTAG:keep me");
    const back = parseUltraStar(out);
    expect(notesOf(back)).toEqual(notesOf(s));
    expect(back.header.bpm).toBeCloseTo(300.5);
    expect(writeUltraStar(back)).toBe(out);
  });

  it("derives beats from seconds when missing or stale", () => {
    const s = parseUltraStar(BASIC);
    const c = cloneSong(s);
    const n = c.tracks[0].lines[0].notes[0];
    delete n.beat;
    delete n.beats;
    const n2 = c.tracks[0].lines[0].notes[1];
    n2.start += (20 * 60) / (300.5 * 4); // moved 20 beats later, beat field stale
    const back = parseUltraStar(writeUltraStar(c));
    const bn = allNotes(back.tracks[0]);
    expect(bn[0].beat).toBe(0);
    expect(bn[0].beats).toBe(4);
    expect(bn[1].beat).toBe(24);
  });

  it("quantizes analyzer-style songs", () => {
    const song: Song = {
      header: { title: "x", artist: "y", bpm: 0, gap: 0 },
      tracks: [
        {
          name: "P1",
          lines: [
            {
              start: 1.01,
              end: 1.5,
              notes: [{ start: 1.01, duration: 0.49, pitch: 62, text: "la", kind: "normal", confidence: 0.3 }],
            },
          ],
        },
      ],
    };
    const q = quantizeSongToBpm(song);
    expect(q.header.bpm).toBe(500);
    const n = q.tracks[0].lines[0].notes[0];
    expect(n.beat).toBeDefined();
    expect(Math.abs(n.start - 1.01)).toBeLessThan(0.02);
    expect(n.confidence).toBe(0.3);
    const back = parseUltraStar(writeUltraStar(q));
    expect(allNotes(back.tracks[0])[0].beat).toBe(n.beat);
  });
});

describe("helpers", () => {
  it("midiToName / songDuration", () => {
    expect(midiToName(60)).toBe("C4");
    expect(midiToName(69)).toBe("A4");
    expect(midiToName(61)).toBe("C#4");
    const s = parseUltraStar(BASIC);
    expect(songDuration(s)).toBeCloseTo(1 + (32 * 60) / (300.5 * 4));
  });
});

describe("fixtures", () => {
  const root = path.resolve(__dirname, "../../fixtures/charts");
  const dirs = existsSync(root) ? readdirSync(root) : [];
  for (const d of dirs) {
    const f = path.join(root, d, "song.txt");
    if (!existsSync(f)) continue;
    it(`round-trips ${d}`, () => {
      const s = parseUltraStar(decodeText(readFileSync(f).buffer as ArrayBuffer));
      expect(s.header.title).not.toBe("");
      expect(allNotes(s.tracks[0]).length).toBeGreaterThan(5);
      const back = parseUltraStar(writeUltraStar(s));
      expect(notesOf(back)).toEqual(notesOf(s));
    });
  }
});
