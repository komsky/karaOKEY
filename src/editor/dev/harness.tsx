/**
 * Dev harness for the editor: `pnpm vite --port 5181 --strictPort`, open
 * http://127.0.0.1:5181/src/editor/dev/harness.html?song=Fixture%20Ch%C3%B3r%20-%20Ma%C5%82a%20Chmurka
 * (&kind=tauri shows the Re-pitch button). Loads a fixture chart straight from fixtures/charts.
 * `?synthetic=300` builds a 300 s song in memory instead (vocal WAV, f0, low-confidence words;
 * `&duet=1` adds a second singer) for the 60 fps check.
 */
import { createRoot } from "react-dom/client";
import { useEffect, useState } from "react";
import "../../styles.css";
import { parseUltraStar, decodeText } from "../../chart";
import type { Analysis, Note, Song, SongEntry } from "../../chart/types";
import type { Platform } from "../../platform/types";
import { EditorScreen } from "../index";

const q = new URLSearchParams(location.search);
const folder = q.get("song") ?? "Fixture Chór - Mała Chmurka";
const base = `/fixtures/charts/${encodeURIComponent(folder)}/`;

const synthSec = Number(q.get("synthetic") ?? 0);
let synth: { entry: SongEntry; wav: ArrayBuffer; url: string } | null = null;

const harnessPlatform = {
  kind: (q.get("kind") as Platform["kind"]) ?? "web",
  async fileUrl(_e: SongEntry, rel: string) {
    if (synth) return synth.url;
    return base + encodeURIComponent(rel);
  },
  async readFile(_e: SongEntry, rel: string) {
    if (synth) return synth.wav.slice(0);
    const r = await fetch(base + encodeURIComponent(rel));
    if (!r.ok) throw new Error(`${r.status} ${rel}`);
    return r.arrayBuffer();
  },
  async saveSong(e: SongEntry) {
    (window as any).__saved = e;
    console.log("[harness] saveSong", e);
  },
  async repitch(e: SongEntry, lines?: number[]) {
    console.log("[harness] repitch", lines);
    return e;
  },
} as unknown as Platform;

/** Deterministic synthetic song: lines of 5-8 syllables, a sung tone per note, f0 + word confidences. */
function synthetic(sec: number, duet: boolean): { entry: SongEntry; wav: ArrayBuffer; url: string } {
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const sr = 16000;
  const pcm = new Float32Array(Math.ceil(sec * sr));
  const hop = 0.01;
  const hz = new Array<number>(Math.ceil(sec / hop)).fill(0);
  const words: Analysis["words"] = [];
  const sylls = ["la ", "na ", "shi", "ning ", "moon ", "o", "ver ", "the ", "ci", "ty ", "we ", "go "];
  const tracks: Song["tracks"] = [{ name: "P1", lines: [] }];
  if (duet) tracks.push({ name: "P2", lines: [] });
  let t = 4;
  let li = 0;
  while (t < sec - 6) {
    const tr = duet ? li % 3 === 2 ? -1 : li % 2 : 0; // duet: P1, P2, both
    const notes: Note[] = [];
    let p = 60 + Math.floor(rnd() * 8);
    const count = 5 + Math.floor(rnd() * 4);
    for (let i = 0; i < count; i++) {
      const dur = 0.18 + rnd() * 0.45;
      p = Math.max(55, Math.min(74, p + Math.round((rnd() - 0.5) * 6)));
      const conf = rnd() < 0.12 ? 0.2 + rnd() * 0.25 : 0.9;
      notes.push({ start: t, duration: dur, pitch: p, text: sylls[(li * 3 + i) % sylls.length], kind: rnd() < 0.05 ? "golden" : "normal" });
      words.push({ word: sylls[(li * 3 + i) % sylls.length].trim(), start: t, end: t + dur, confidence: conf, line: li });
      const f = 440 * Math.pow(2, (p - 69) / 12);
      for (let k = Math.floor(t * sr); k < Math.min(pcm.length, (t + dur) * sr); k++) {
        const env = Math.min(1, (k / sr - t) * 30, (t + dur - k / sr) * 30);
        const ph = (2 * Math.PI * f * k) / sr;
        pcm[k] += env * (0.45 * Math.sin(ph) + 0.2 * Math.sin(2 * ph) + 0.1 * Math.sin(3 * ph));
      }
      for (let k = Math.floor(t / hop); k < (t + dur) / hop; k++) hz[k] = f;
      t += dur + 0.05 + rnd() * 0.15;
    }
    const line = { notes, start: notes[0].start, end: t };
    if (tr < 0) {
      tracks[0].lines.push(line);
      tracks[1].lines.push(structuredClone(line));
    } else tracks[tr].lines.push(line);
    t += 1 + rnd() * 2.5;
    li++;
  }
  // 16-bit PCM WAV
  const buf = new ArrayBuffer(44 + pcm.length * 2);
  const dv = new DataView(buf);
  const str = (o: number, s: string) => [...s].forEach((c, i) => dv.setUint8(o + i, c.charCodeAt(0)));
  str(0, "RIFF");
  dv.setUint32(4, 36 + pcm.length * 2, true);
  str(8, "WAVEfmt ");
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true);
  dv.setUint16(22, 1, true);
  dv.setUint32(24, sr, true);
  dv.setUint32(28, sr * 2, true);
  dv.setUint16(32, 2, true);
  dv.setUint16(34, 16, true);
  str(36, "data");
  dv.setUint32(40, pcm.length * 2, true);
  for (let i = 0; i < pcm.length; i++) dv.setInt16(44 + i * 2, Math.max(-1, Math.min(1, pcm[i] * 0.8)) * 32767, true);
  const song: Song = {
    header: { title: `Synthetic ${Math.round(sec / 60)}-minute${duet ? " duet" : ""}`, artist: "Harness", bpm: 300, gap: 0, audio: "audio.wav", vocals: "vocals.wav" },
    tracks,
  };
  const analysis: Analysis = {
    version: 1,
    audioHash: "synthetic",
    durationSec: sec,
    words,
    sections: [],
    f0: { hopSec: hop, hz },
    alignmentSource: "ctc",
  };
  const url = URL.createObjectURL(new Blob([buf], { type: "audio/wav" }));
  return { entry: { id: `synthetic-${sec}`, folder: "synthetic", song, analysis, status: "needs-review" }, wav: buf, url };
}

async function load(): Promise<SongEntry> {
  if (synthSec > 0) {
    synth = synthetic(synthSec, q.get("duet") === "1");
    return synth.entry;
  }
  const txt = decodeText(await (await fetch(base + "song.txt")).arrayBuffer());
  const song = parseUltraStar(txt);
  let analysis: Analysis | undefined;
  try {
    const r = await fetch(base + "analysis.json");
    if (r.ok && r.headers.get("content-type")?.includes("json")) analysis = await r.json();
  } catch {
    /* none */
  }
  return { id: folder, folder, song, analysis, status: analysis ? "needs-review" : "ready" };
}

function Harness() {
  const [entry, setEntry] = useState<SongEntry | null>(null);
  const [closed, setClosed] = useState<string | null>(null);
  useEffect(() => {
    load().then(setEntry, (e) => setClosed(String(e)));
  }, []);
  if (closed) return <div style={{ color: "#fff", padding: 40, fontFamily: "Inter" }}>{closed}</div>;
  if (!entry) return null;
  return (
    <EditorScreen
      entry={entry}
      platform={harnessPlatform}
      onClose={(saved) => setClosed(saved ? "Closed (saved)" : "Closed (not saved)")}
    />
  );
}

createRoot(document.getElementById("root")!).render(<Harness />);
