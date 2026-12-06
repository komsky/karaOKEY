import { describe, expect, it } from "vitest";
import { FIRST_BATCH, orderForDisplay, parseScannedSliced, type ScannedSong } from "./scan";

const song = (i: number, artist = `Artist ${String(i).padStart(3, "0")}`): ScannedSong => ({
  dir: `C:\\Music\\KaraOKEY\\Song ${i}`,
  chart: "song.txt",
  songTxt: `#TITLE:Title ${i}\r\n#ARTIST:${artist}\r\n#BPM:300\r\n#GAP:0\r\n#COVER:cover.jpg\r\n: 0 2 60 la\r\nE\r\n`,
  mtime: 1,
  metaJson: i === 1 ? '{"edited":true}' : undefined,
  analysisJson: i === 2 ? '{"version":1,"words":[{"text":"la","start":0,"end":1,"confidence":0.1}]}' : undefined,
});

describe("scan_library results", () => {
  it("orders by artist then title from the header only", () => {
    const list = [song(1, "Zespół"), song(2, "Ąbba"), song(3, "beta")];
    expect(orderForDisplay(list).map((s) => s.dir.slice(-6))).toEqual(["Song 2", "Song 3", "Song 1"]);
  });

  it("parses in slices, first screenful first, and keeps every song", async () => {
    const list = Array.from({ length: 150 }, (_, i) => song(149 - i));
    const partials: number[] = [];
    const seen: string[] = [];
    const out = await parseScannedSliced(list, (e, s) => seen.push(`${e.id}|${s.chart}`), (soFar) => partials.push(soFar.length));
    expect(out).toHaveLength(150);
    expect(partials[0]).toBe(FIRST_BATCH);
    expect(out[0].song.header.artist).toBe("Artist 000");
    expect(seen[0]).toBe("Song 0|song.txt");
    expect(out.find((e) => e.id === "Song 1")?.meta?.edited).toBe(true);
    expect(out.find((e) => e.id === "Song 2")?.status).toBe("needs-review");
  });

  it("skips a folder that does not parse", async () => {
    const bad = { ...song(5), songTxt: undefined as unknown as string };
    const out = await parseScannedSliced([song(4), bad], () => {});
    expect(out.map((e) => e.id)).toEqual(["Song 4"]);
  });
});
