import { describe, expect, it } from "vitest";
import { webPlatform } from "./web";
import { songStatus } from "./common";

describe("web platform (fixtures)", () => {
  it("lists bundled fixture songs with status", async () => {
    const songs = await webPlatform.listSongs();
    expect(songs.length).toBeGreaterThanOrEqual(4);
    const duet = songs.find((s) => s.song.tracks.length === 2);
    expect(duet?.song.tracks.map((t) => t.name)).toEqual(["Ada", "Ben"]);
    const pl = songs.find((s) => s.song.header.language === "Polish")!;
    expect(pl.analysis?.words.length).toBeGreaterThan(5);
    expect(pl.status).toBe("needs-review");
    expect(songs.filter((s) => s !== pl).every((s) => s.status === "ready")).toBe(true);
    expect(await webPlatform.fileUrl(pl, "audio.mp3")).toMatch(/audio\.mp3/);
    expect(pl.coverUrl).toMatch(/cover\.jpg/);
    await expect(webPlatform.startImport({}, () => {})).rejects.toThrow(/desktop app/);
  });
  it("edited songs are ready", () => {
    const a = { words: [{ confidence: 0.2 }] } as never;
    expect(songStatus(a, { edited: true })).toBe("ready");
    expect(songStatus(a, {})).toBe("needs-review");
  });
});
