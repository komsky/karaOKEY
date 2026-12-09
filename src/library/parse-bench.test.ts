/**
 * Library parse cost on the desktop path: `scan_library` returns raw texts for every song and the
 * webview parses them (src/platform/scan.ts). 500 synthetic songs shaped like the Rust benchmark
 * (src-tauri/src/library_index.rs `bench_500_songs`): ~6 KB chart (40 lines x 7 notes) + 280-word
 * analysis.json + meta.json. Prints the timings; results are in docs/performance.md.
 */
import { describe, expect, it } from "vitest";
import { parseScanned, parseScannedSliced, type ScannedSong } from "../platform/scan";
import { sortEntries } from "../platform/common";

function chart(i: number): string {
  let s = `#TITLE:Song ${i}\n#ARTIST:Artist ${i % 97}\n#LANGUAGE:English\n#MP3:audio.mp3\n#COVER:cover.jpg\n#BPM:300\n#GAP:1200\n`;
  let beat = 0;
  for (let l = 0; l < 40; l++) {
    for (let w = 0; w < 7; w++) {
      s += `: ${beat} 3 ${60 + ((w * 3 + l) % 12)} word${w}${l} \n`;
      beat += 4;
    }
    s += `- ${beat}\n`;
    beat += 4;
  }
  return s + "E\n";
}

const analysis = JSON.stringify({
  version: 1,
  bpm: 120,
  words: Array.from({ length: 280 }, (_, i) => ({ text: `word${i}`, start: i * 0.4, end: i * 0.4 + 0.35, confidence: 0.93 })),
});

export function syntheticScan(n = 500): ScannedSong[] {
  return Array.from({ length: n }, (_, i) => ({
    dir: `/lib/Song ${String(i).padStart(4, "0")}`,
    chart: "song.txt",
    songTxt: chart(i),
    mtime: 0,
    analysisJson: analysis,
    metaJson: `{"source":"suno","sunoId":"${i}"}`,
    coverPath: `/lib/Song ${i}/cover.jpg`,
  }));
}

const median = (xs: number[]) => xs.slice().sort((a, b) => a - b)[Math.floor(xs.length / 2)];

describe("library parse benchmark (500 songs)", () => {
  it("parses 500 scanned charts", async () => {
    const scan = syntheticScan(500);
    const json = JSON.stringify({ songs: scan });
    parseScanned(scan.slice(0, 50)); // warm up the JIT
    const ipcParse: number[] = [];
    const full: number[] = [];
    const chartsOnly: number[] = [];
    const first60: number[] = [];
    let n = 0;
    for (let r = 0; r < 7; r++) {
      let t = performance.now();
      const res = JSON.parse(json) as { songs: ScannedSong[] };
      ipcParse.push(performance.now() - t);
      t = performance.now();
      const entries = sortEntries(parseScanned(res.songs));
      full.push(performance.now() - t);
      n = entries.length;
      t = performance.now();
      parseScanned(res.songs.map((s) => ({ ...s, analysisJson: undefined })));
      chartsOnly.push(performance.now() - t);
      t = performance.now();
      parseScanned(res.songs.slice(0, 60));
      first60.push(performance.now() - t);
    }
    expect(n).toBe(500);
    // what the main thread pays to receive the worker's result (structured clone, both halves)
    const parsed = parseScanned(JSON.parse(json).songs);
    const clone: number[] = [];
    const v8 = await import("node:v8");
    const wire = v8.serialize(parsed);
    for (let r = 0; r < 5; r++) {
      const t = performance.now();
      v8.deserialize(wire);
      clone.push(performance.now() - t);
    }
    console.log(
      `BENCH parse 500 songs (median of 7): IPC JSON.parse ${median(ipcParse).toFixed(1)} ms (${(json.length / 1e6).toFixed(1)} MB) | ` +
        `charts+analysis+meta ${median(full).toFixed(1)} ms | charts only ${median(chartsOnly).toFixed(1)} ms | first 60 ${median(first60).toFixed(1)} ms | receiving it from a worker (structured-clone deserialize) ${median(clone).toFixed(1)} ms`,
    );
  }, 30_000); // 7 full rounds take ~5-6.5 s on a shared CI runner (vitest's default 5 s cut it off); prints, asserts no time

  it("sliced parse: first screenful quickly, no long task", async () => {
    const scan = syntheticScan(500);
    await parseScannedSliced(scan.slice(0, 80), () => {}); // warm up
    const first: number[] = [];
    const total: number[] = [];
    const longest: number[] = [];
    for (let r = 0; r < 5; r++) {
      let last = performance.now();
      let maxGap = 0;
      const t0 = last;
      // the event loop gets a turn between slices: a timer that measures how long each task ran
      let running = true;
      const tick = () => {
        const now = performance.now();
        maxGap = Math.max(maxGap, now - last);
        last = now;
        if (running) setTimeout(tick, 0);
      };
      setTimeout(tick, 0);
      let firstAt = 0;
      const out = await parseScannedSliced(scan, () => {}, () => (firstAt ||= performance.now() - t0));
      running = false;
      total.push(performance.now() - t0);
      first.push(firstAt);
      longest.push(maxGap);
      expect(out).toHaveLength(500);
    }
    console.log(
      `BENCH sliced parse 500 songs (median of 5): first 60 shown after ${median(first).toFixed(1)} ms | all parsed after ${median(total).toFixed(1)} ms | longest gap between timer ticks ${median(longest).toFixed(1)} ms`,
    );
  });
});
