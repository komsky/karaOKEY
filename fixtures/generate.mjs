#!/usr/bin/env node
/**
 * Generates the bundled test songs in fixtures/charts/ (all ORIGINAL lyrics + melodies, CC0).
 * Each folder: song.txt (UltraStar 1.2.0), audio.mp3 (mix), instrumental.mp3, vocals.mp3 (sine "guide"),
 * cover.jpg, meta.json, and for one song analysis.json with low-confidence words.
 *
 * Requires ffmpeg on PATH. Run: node fixtures/generate.mjs
 */
import { mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import os from "node:os";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, "charts");
const SR = 22050;
const BPM = 480; // UltraStar bpm: 1 beat = 31.25 ms; musical tempo 120 -> quarter = 16 beats, eighth = 8 beats
const EIGHTH = 8;
const GAP_MS = 2000;
const beatSec = 60 / (BPM * 4);

const NOTE_IDX = { C: 0, "C#": 1, Db: 1, D: 2, "D#": 3, Eb: 3, E: 4, F: 5, "F#": 6, Gb: 6, G: 7, "G#": 8, Ab: 8, A: 9, "A#": 10, Bb: 10, B: 11 };
const midi = (name) => {
  const m = /^([A-G][#b]?)(-?\d)$/.exec(name);
  return NOTE_IDX[m[1]] + (parseInt(m[2], 10) + 1) * 12;
};
const KIND_CHAR = { normal: ":", golden: "*", freestyle: "F", rap: "R", rapGolden: "G" };

/**
 * Line DSL: tokens "text/Pitch/eighths[/kind]" separated by spaces.
 * text ending in "-" = syllable continues the word (no space after); "_" = rest (eighths only: "_/2").
 * kind: * golden, F freestyle, R rap, G rap-golden.
 */
function parseLine(dsl) {
  const out = [];
  for (const tok of dsl.trim().split(/\s+/)) {
    const [t, p, len, k] = tok.split("/");
    if (t === "_") {
      out.push({ rest: true, eighths: parseFloat(p) });
      continue;
    }
    const cont = t.endsWith("-");
    const text = (cont ? t.slice(0, -1) : t + " ").replace(/\+/g, " ");
    const kind = { "*": "golden", F: "freestyle", R: "rap", G: "rapGolden" }[k] ?? "normal";
    out.push({ text, pitch: midi(p), eighths: parseFloat(len), kind });
  }
  return out;
}

/** Lay out lines one after another: each line starts on a bar (8 eighths) boundary, one beat gap between notes. */
function layout(lines, startBar = 0) {
  let cursor = startBar * 8 * EIGHTH;
  const res = [];
  for (const l of lines) {
    if (l.bar !== undefined) cursor = l.bar * 8 * EIGHTH;
    const notes = [];
    let b = cursor;
    for (const tok of parseLine(l.dsl)) {
      const len = Math.round(tok.eighths * EIGHTH);
      if (!tok.rest) notes.push({ ...tok, beat: b, beats: Math.max(1, len - 1) });
      b += len;
    }
    res.push({ track: l.track ?? 0, notes, section: l.section });
    const bars = Math.ceil((b - cursor) / (8 * EIGHTH));
    cursor += (bars + (l.pause ?? 1)) * 8 * EIGHTH;
  }
  return { lines: res, endBeat: cursor };
}

function songTxt(s, laid) {
  const h = [
    "#VERSION:1.2.0",
    `#TITLE:${s.title}`,
    `#ARTIST:${s.artist}`,
    `#LANGUAGE:${s.language}`,
    `#GENRE:Test`,
    `#YEAR:2026`,
    `#CREATOR:KaraOKEY fixtures`,
    "#AUDIO:audio.mp3",
    "#MP3:audio.mp3",
    "#VOCALS:vocals.mp3",
    "#INSTRUMENTAL:instrumental.mp3",
    "#COVER:cover.jpg",
    `#BPM:${BPM}`,
    `#GAP:${GAP_MS}`,
    `#PREVIEWSTART:${(GAP_MS / 1000).toFixed(1)}`,
  ];
  const duet = laid.lines.some((l) => l.track === 1);
  if (duet) h.push(`#P1:${s.singers[0]}`, `#P2:${s.singers[1]}`);
  const body = [];
  const tracks = duet ? [0, 1] : [0];
  for (const t of tracks) {
    if (duet) body.push(`P${t + 1}`);
    const lines = laid.lines.filter((l) => l.track === t || l.track === 2);
    lines.forEach((l, i) => {
      if (i > 0) {
        const prev = lines[i - 1].notes.at(-1);
        body.push(`- ${prev.beat + prev.beats}`);
      }
      for (const n of l.notes) body.push(`${KIND_CHAR[n.kind]} ${n.beat} ${n.beats} ${n.pitch - 60} ${n.text}`);
    });
  }
  return [...h, ...body, "E", ""].join("\n");
}

/* --------------------------------------------------------------- synthesis */

let seed = 12345;
const rand = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
const b2s = (beat) => GAP_MS / 1000 + beat * beatSec;
const hz = (m) => 440 * Math.pow(2, (m - 69) / 12);

function synthVocals(buf, notes, voice = 0) {
  for (const n of notes) {
    const t0 = b2s(n.beat);
    const dur = n.beats * beatSec;
    const i0 = Math.floor(t0 * SR);
    const len = Math.floor(dur * SR);
    const f = hz(n.pitch);
    let ph = 0;
    const amp = n.kind === "rap" || n.kind === "rapGolden" ? 0.18 : n.kind === "freestyle" ? 0.2 : 0.32;
    for (let i = 0; i < len && i0 + i < buf.length; i++) {
      const t = i / SR;
      const env = Math.min(1, t / 0.02) * Math.min(1, (dur - t) / 0.04);
      const vib = 1 + 0.004 * Math.sin(2 * Math.PI * 5.5 * t) * Math.min(1, t / 0.25);
      ph += (2 * Math.PI * f * vib) / SR;
      let s = Math.sin(ph) + 0.35 * Math.sin(2 * ph) + 0.15 * Math.sin(3 * ph);
      if (voice === 1) s = Math.sin(ph) + 0.5 * Math.sin(3 * ph) * 0.4 + 0.2 * Math.sin(2 * ph);
      if (n.kind === "rap" || n.kind === "rapGolden") s = s * 0.5 + (rand() * 2 - 1) * 0.5;
      buf[i0 + i] += amp * env * s;
    }
  }
}

function synthBacking(buf, chords, totalSec) {
  const bar = 2.0; // 4 quarters at 120 bpm
  const start = GAP_MS / 1000 - bar; // one count-in bar before beat 0
  for (let k = 0; ; k++) {
    const t0 = start + k * bar;
    if (t0 >= totalSec - 0.1) break;
    if (t0 < 0) continue;
    const ch = chords[k % chords.length].map(midi);
    // pad: triangle chord, whole bar
    const i0 = Math.floor(t0 * SR);
    const len = Math.floor(bar * SR);
    for (let i = 0; i < len && i0 + i < buf.length; i++) {
      const t = i / SR;
      const env = Math.min(1, t / 0.05) * Math.min(1, (bar - t) / 0.1);
      let s = 0;
      for (const m of ch) {
        const p = (t * hz(m)) % 1;
        s += 4 * Math.abs(p - 0.5) - 1;
      }
      // bass on quarters
      const q = t % 0.5;
      const bassEnv = Math.exp(-q * 6);
      s = s * 0.05 + 0.18 * bassEnv * Math.sin(2 * Math.PI * hz(ch[0] - 12) * t);
      // click / kick on quarters
      if (q < 0.03) s += 0.25 * Math.exp(-q * 120) * Math.sin(2 * Math.PI * 60 * q);
      buf[i0 + i] += env * s;
    }
  }
}

function wav(buf) {
  const data = Buffer.alloc(buf.length * 2);
  let peak = 0;
  for (const v of buf) peak = Math.max(peak, Math.abs(v));
  const g = peak > 0.95 ? 0.95 / peak : 1;
  for (let i = 0; i < buf.length; i++) data.writeInt16LE(Math.round(Math.max(-1, Math.min(1, buf[i] * g)) * 32767), i * 2);
  const h = Buffer.alloc(44);
  h.write("RIFF", 0);
  h.writeUInt32LE(36 + data.length, 4);
  h.write("WAVEfmt ", 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(SR, 24);
  h.writeUInt32LE(SR * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36);
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

function toMp3(buf, dest) {
  const tmp = path.join(os.tmpdir(), `karaokey-fx-${process.pid}.wav`);
  writeFileSync(tmp, wav(buf));
  execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-i", tmp, "-ac", "1", "-ar", String(SR), "-b:a", "48k", dest]);
  rmSync(tmp);
}

function cover(dest, c0, c1, title) {
  const esc = title.replace(/[:'\\]/g, "");
  const args = ["-y", "-loglevel", "error", "-f", "lavfi", "-i", `gradients=s=320x320:c0=${c0}:c1=${c1}:x0=0:y0=0:x1=320:y1=320`];
  try {
    execFileSync("ffmpeg", [...args, "-vf", `drawtext=text='${esc}':fontcolor=white:fontsize=28:x=(w-tw)/2:y=(h-th)/2`, "-frames:v", "1", dest]);
  } catch {
    execFileSync("ffmpeg", [...args, "-frames:v", "1", dest]);
  }
}

/* --------------------------------------------------------------- songs (original) */

const SONGS = [
  {
    folder: "Fixture Band - Neon Kettle",
    title: "Neon Kettle",
    artist: "Fixture Band",
    language: "English",
    colors: ["0xFF3D8B", "0x2A1B5C"],
    chords: [["C3", "E3", "G3"], ["A2", "C3", "E3"], ["F2", "A2", "C3"], ["G2", "B2", "D3"]],
    lines: [
      { dsl: "The/E4/1 ket-/G4/1 tle/G4/2 hums/A4/2 a/G4/1 song/E4/3", section: "Verse" },
      { dsl: "steam/E4/1 is/D4/1 ris-/E4/1 ing/G4/1 slow/E4/4" },
      { dsl: "lit/C4/1 by/D4/1 neon/E4/2 in/D4/1 the/C4/1 kit-/D4/1 chen/E4/3" },
      { dsl: "pour/G4/2 a/E4/1 cup/D4/2 and/D4/1 go/C4/4" },
      { dsl: "Oh/G4/2 ne-/A4/1 on/G4/1 ket-/E4/1 tle/D4/1 shine/E4/4", section: "Chorus" },
      { dsl: "sing/A4/2 me/G4/1 back/E4/1 to/D4/1 morn-/E4/1 ing/C4/4" },
      { dsl: "ne-/G4/1 on/A4/1 ket-/G4/1 tle/E4/1 shine/D4/2 on/C4/6" },
    ],
  },
  {
    folder: "Fixture Duo - Two Lanterns",
    title: "Two Lanterns",
    artist: "Fixture Duo",
    language: "English",
    singers: ["Ada", "Ben"],
    colors: ["0x3DE0FF", "0xFF3D8B"],
    chords: [["G2", "B2", "D3"], ["E2", "G2", "B2"], ["C3", "E3", "G3"], ["D3", "F#3", "A3"]],
    lines: [
      { track: 0, dsl: "I/D4/1 hold/G4/2 a/A4/1 lan-/B4/1 tern/A4/1 high/G4/4", section: "Verse" },
      { track: 1, dsl: "I/B3/1 hold/D4/2 one/E4/1 down/D4/2 low/B3/4" },
      { track: 0, dsl: "yours/G4/2 is/A4/1 gold/B4/3 and/A4/1 mine/G4/1 is/A4/1 blue/G4/3" },
      { track: 1, dsl: "the/D4/1 night/E4/2 is/D4/1 long/B3/2 for/A3/1 two/G3/4" },
      { track: 2, dsl: "Two/G4/2 lan-/A4/1 terns/B4/1 on/A4/1 the/G4/1 road/A4/4", section: "Chorus" },
      { track: 2, dsl: "we/B4/1 walk/A4/1 un-/G4/1 til/E4/1 the/D4/1 dawn/G4/6" },
    ],
  },
  {
    folder: "Fixture Crew - Rocket Sauce",
    title: "Rocket Sauce",
    artist: "Fixture Crew",
    language: "English",
    colors: ["0xFFC53D", "0x0E0B1F"],
    chords: [["A2", "C3", "E3"], ["F2", "A2", "C3"], ["C3", "E3", "G3"], ["G2", "B2", "D3"]],
    lines: [
      { dsl: "Hot/A4/1 hot/A4/1 rock-/C5/1 et/A4/1 sauce/G4/4/*", section: "Chorus" },
      { dsl: "pour/E4/1 it/G4/1 on/A4/1 the/G4/1 moon/E4/4/*" },
      { dsl: "Yeah/A4/4/F come/G4/2/F on/E4/2/F" },
      { dsl: "chop/C4/1/R the/C4/1/R chil-/C4/1/R li/C4/1/R mix/C4/1/R it/C4/1/R up/C4/2/G", section: "Rap" },
      { dsl: "stir/C4/1/R it/C4/1/R in/C4/1/R the/C4/1/R cos-/C4/1/R mic/C4/1/R cup/C4/2/G" },
      { dsl: "Hot/A4/1 hot/A4/1 rock-/C5/1 et/A4/1 sauce/E5/6/*", section: "Chorus" },
    ],
  },
  {
    folder: "Fixture Chór - Mała Chmurka",
    title: "Mała Chmurka",
    artist: "Fixture Chór",
    language: "Polish",
    colors: ["0x7CF0A9", "0x2A1B5C"],
    chords: [["D3", "F3", "A3"], ["A#2", "D3", "F3"], ["C3", "E3", "G3"], ["A2", "C#3", "E3"]],
    withAnalysis: true,
    lowConfidence: new Set([3, 9, 10, 15]), // word indexes the "aligner" was unsure about
    lines: [
      { dsl: "Ma-/D4/1 ła/F4/1 chmur-/A4/1 ka/G4/1 le-/F4/1 ci/E4/1 w/D4/1 dal/A4/3", section: "Zwrotka" },
      { dsl: "nad/F4/1 łą-/G4/1 ką/A4/2 i/G4/1 nad/F4/1 la-/E4/1 sem/D4/3" },
      { dsl: "Leć/A4/2 chmur-/A#4/1 ko/A4/1 leć/G4/2 da-/F4/1 le-/E4/1 ko/D4/4", section: "Refren" },
      { dsl: "wróć/F4/1 do/E4/1 nas/D4/2 z/C#4/1 cie-/D4/1 płym/E4/1 desz-/E4/1 czem/D4/5" },
    ],
  },
];

/* --------------------------------------------------------------- build */

function analysisFor(s, laid, audioHash, totalSec) {
  // words: group syllables into words (a word ends at a syllable whose text ends with a space)
  const words = [];
  const f0Hop = 0.01;
  const hzArr = new Array(Math.ceil(totalSec / f0Hop)).fill(0);
  laid.lines.forEach((l, li) => {
    let cur = null;
    for (const n of l.notes) {
      const st = b2s(n.beat);
      const en = b2s(n.beat + n.beats);
      for (let k = Math.floor(st / f0Hop); k < Math.min(hzArr.length, Math.ceil(en / f0Hop)); k++)
        hzArr[k] = Math.round(hz(n.pitch) * 100) / 100;
      if (!cur) cur = { word: "", start: st, end: en, confidence: 0.92, line: li };
      cur.word += n.text.trim();
      cur.end = en;
      if (n.text.endsWith(" ")) {
        words.push(cur);
        cur = null;
      }
    }
    if (cur) words.push(cur);
  });
  words.forEach((w, i) => {
    w.word = w.word.replace(/_/g, " ");
    w.start = Math.round(w.start * 1000) / 1000;
    w.end = Math.round(w.end * 1000) / 1000;
    w.confidence = s.lowConfidence.has(i) ? 0.31 + (i % 3) * 0.05 : 0.9 + (i % 5) * 0.015;
  });
  const sections = laid.lines
    .map((l) => (l.section ? { name: l.section, start: Math.round(b2s(l.notes[0].beat) * 1000) / 1000 } : null))
    .filter(Boolean);
  return {
    version: 1,
    audioHash,
    durationSec: Math.round(totalSec * 1000) / 1000,
    words,
    sections,
    f0: { hopSec: f0Hop, hz: hzArr },
    key: "D minor",
    alignmentSource: "ctc",
    separation: "fixture-synth",
  };
}

mkdirSync(OUT, { recursive: true });
for (const s of SONGS) {
  const dir = path.join(OUT, s.folder);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const laid = layout(s.lines, 0);
  const totalSec = b2s(laid.endBeat) + 1;
  const n = Math.ceil(totalSec * SR);
  const vocals = new Float32Array(n);
  const inst = new Float32Array(n);
  for (const l of laid.lines) {
    if (l.track === 2) {
      synthVocals(vocals, l.notes, 0);
      synthVocals(vocals, l.notes.map((x) => ({ ...x, pitch: x.pitch - 5 })), 1);
    } else synthVocals(vocals, l.notes, l.track);
  }
  synthBacking(inst, s.chords, totalSec);
  const mix = new Float32Array(n);
  for (let i = 0; i < n; i++) mix[i] = inst[i] + 0.8 * vocals[i];

  writeFileSync(path.join(dir, "song.txt"), songTxt(s, laid));
  toMp3(mix, path.join(dir, "audio.mp3"));
  toMp3(inst, path.join(dir, "instrumental.mp3"));
  toMp3(vocals, path.join(dir, "vocals.mp3"));
  cover(path.join(dir, "cover.jpg"), s.colors[0], s.colors[1], s.title);
  const meta = { source: "file", importedAt: "2026-12-05T00:00:00Z", edited: false, styleTags: "synth fixture" };
  writeFileSync(path.join(dir, "meta.json"), JSON.stringify(meta, null, 2) + "\n");
  if (s.withAnalysis) {
    const hash = createHash("sha256").update(readFileSync(path.join(dir, "audio.mp3"))).digest("hex");
    writeFileSync(path.join(dir, "analysis.json"), JSON.stringify(analysisFor(s, laid, hash, totalSec)) + "\n");
  }
  console.log(`wrote ${s.folder} (${totalSec.toFixed(1)} s)`);
}
if (!existsSync(path.join(OUT, "README.md")))
  writeFileSync(
    path.join(OUT, "README.md"),
    "Generated by `node fixtures/generate.mjs`. Original lyrics and synthesized audio, public domain (CC0).\n",
  );
