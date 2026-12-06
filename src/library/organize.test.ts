import { describe, expect, it } from "vitest";
import type { SongEntry } from "../chart/types";
import {
  addToPlaylist,
  applyFilters,
  continueRow,
  createPlaylist,
  deletePlaylist,
  filterCounts,
  guessLanguage,
  mostSungTonight,
  moveInPlaylist,
  normLanguage,
  playlistSongs,
  recordPlay,
  removeFromPlaylist,
  renamePlaylist,
  sanitizeHistory,
  sanitizePlaylists,
  songLanguage,
  sortSongs,
  toggleId,
  TONIGHT_MS,
  type SongFacts,
} from "./organize";
import { makeStressSongs, stressCount } from "./stress";
import { buildEntry } from "../platform/common";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

function song(id: string, o: { title?: string; artist?: string; lang?: string; lyrics?: string; duet?: boolean; status?: SongEntry["status"]; importedAt?: string } = {}): SongEntry {
  const line = { start: 0, end: 1, notes: [{ type: ":" as const, start: 0, length: 1, pitch: 0, text: o.lyrics ?? "la la" }] };
  const track = { lines: [line] };
  return {
    id,
    folder: id,
    status: o.status ?? "ready",
    meta: { importedAt: o.importedAt },
    song: {
      header: { title: o.title ?? id, artist: o.artist ?? "A", bpm: 120, gap: 0, language: o.lang },
      tracks: o.duet ? [track, track] : [track],
    },
  } as unknown as SongEntry;
}

const facts = (p: Partial<SongFacts> = {}): SongFacts => ({ favourites: new Set(), history: {}, best: {}, ...p });

describe("language", () => {
  it("normalises #LANGUAGE values", () => {
    expect(normLanguage("Polish")).toBe("pl");
    expect(normLanguage("polski")).toBe("pl");
    expect(normLanguage("English")).toBe("en");
    expect(normLanguage("en")).toBe("en");
    expect(normLanguage("German")).toBeUndefined();
    expect(normLanguage(undefined)).toBeUndefined();
  });
  it("guesses from lyrics when the header has none", () => {
    expect(guessLanguage("Mała chmurka płynie nad rzeką, nie wiem gdzie się podziać")).toBe("pl");
    expect(guessLanguage("I love you baby and the night is young")).toBe("en");
    expect(guessLanguage("la")).toBeUndefined();
    expect(songLanguage(song("x", { lyrics: "Kocham cię, moja miłość, serce się śmieje" }))).toBe("pl");
    expect(songLanguage(song("y", { lang: "English", lyrics: "Kocham cię" }))).toBe("en");
  });
});

describe("filters", () => {
  const songs = [
    song("a", { lang: "Polish", duet: true }),
    song("b", { lang: "English", status: "needs-review" }),
    song("c", { lang: "English" }),
    song("d", { lyrics: "nie wiem gdzie się podziać, moja miłość" }),
  ];
  const f = facts({ favourites: new Set(["a", "c"]), history: { c: { plays: 2, lastAt: 5, recent: [5] } }, best: { b: 7000 } });
  const ids = (l: SongEntry[]) => l.map((s) => s.id);

  it("no chips = everything", () => expect(ids(applyFilters(songs, [], f))).toEqual(["a", "b", "c", "d"]));
  it("single chips", () => {
    expect(ids(applyFilters(songs, ["duets"], f))).toEqual(["a"]);
    expect(ids(applyFilters(songs, ["favourites"], f))).toEqual(["a", "c"]);
    expect(ids(applyFilters(songs, ["needsReview"], f))).toEqual(["b"]);
    expect(ids(applyFilters(songs, ["pl"], f))).toEqual(["a", "d"]);
    expect(ids(applyFilters(songs, ["en"], f))).toEqual(["b", "c"]);
    // never sung: no plays and no high score
    expect(ids(applyFilters(songs, ["neverSung"], f))).toEqual(["a", "d"]);
  });
  it("chips AND together; language chips OR with each other", () => {
    expect(ids(applyFilters(songs, ["favourites", "en"], f))).toEqual(["c"]);
    expect(ids(applyFilters(songs, ["pl", "en"], f))).toEqual(["a", "b", "c", "d"]);
    expect(ids(applyFilters(songs, ["favourites", "neverSung"], f))).toEqual(["a"]);
  });
  it("counts what each chip would leave", () => {
    const c = filterCounts(songs, ["favourites"], f);
    expect(c.favourites).toBe(2);
    expect(c.en).toBe(1);
    expect(c.duets).toBe(1);
    expect(c.needsReview).toBe(0);
  });
});

describe("sort", () => {
  const songs = [
    song("a", { title: "beta", artist: "Zed", importedAt: "2026-01-01" }),
    song("b", { title: "Alpha", artist: "Ann", importedAt: "2026-03-01" }),
    song("c", { title: "gamma", artist: "Ann", importedAt: "2026-02-01" }),
  ];
  const f = facts({
    history: { a: { plays: 5, lastAt: 1, recent: [] }, c: { plays: 2, lastAt: 9, recent: [] } },
    best: { c: 9000, b: 4000 },
  });
  const order = (k: Parameters<typeof sortSongs>[1]) => sortSongs(songs, k, f).map((s) => s.id);
  it("recently added", () => expect(order("recent")).toEqual(["b", "c", "a"]));
  it("title (case-insensitive)", () => expect(order("title")).toEqual(["b", "a", "c"]));
  it("artist then title", () => expect(order("artist")).toEqual(["b", "c", "a"]));
  it("most sung", () => expect(order("mostSung")).toEqual(["a", "c", "b"]));
  it("best score (unscored last)", () => expect(order("bestScore")).toEqual(["c", "b", "a"]));
  it("does not mutate the input", () => {
    sortSongs(songs, "title", f);
    expect(songs.map((s) => s.id)).toEqual(["a", "b", "c"]);
  });
});

describe("history rows", () => {
  const songs = [song("a"), song("b"), song("c")];
  it("records plays and lists recent first", () => {
    let h = recordPlay({}, "a", 1000);
    h = recordPlay(h, "b", 2000);
    h = recordPlay(h, "a", 3000);
    expect(h.a).toMatchObject({ plays: 2, lastAt: 3000, recent: [1000, 3000] });
    expect(continueRow(songs, h).map((s) => s.id)).toEqual(["a", "b"]);
  });
  it("most sung tonight counts only recent plays", () => {
    const now = 100 * TONIGHT_MS;
    let h = recordPlay({}, "c", now - TONIGHT_MS - 1); // yesterday
    h = recordPlay(h, "c", now - TONIGHT_MS - 2);
    h = recordPlay(h, "b", now - 1000);
    h = recordPlay(h, "a", now - 500);
    h = recordPlay(h, "a", now - 100);
    expect(mostSungTonight(songs, h, now).map((x) => [x.entry.id, x.plays])).toEqual([
      ["a", 2],
      ["b", 1],
    ]);
  });
  it("sanitises stored history", () => {
    expect(sanitizeHistory({ a: { plays: 1, lastAt: 2, recent: [2, "x"] }, b: "junk", c: { lastAt: 3 } })).toEqual({ a: { plays: 1, lastAt: 2, recent: [2] } });
    expect(sanitizeHistory([1, 2])).toEqual({});
  });
});

describe("favourites + playlists", () => {
  it("toggles ids", () => {
    expect(toggleId(["a"], "b")).toEqual(["a", "b"]);
    expect(toggleId(["a", "b"], "a")).toEqual(["b"]);
  });
  it("create / rename / add / move / remove / delete", () => {
    let l = createPlaylist([], "Party", "p1", 1);
    l = createPlaylist(l, "party", "p2", 2); // names stay unique (case-insensitive)
    expect(l.map((p) => p.name)).toEqual(["Party", "party 2"]);
    l = renamePlaylist(l, "p2", "Ballads");
    l = renamePlaylist(l, "p2", "   "); // blank names ignored
    expect(l[1]!.name).toBe("Ballads");
    expect(renamePlaylist(l, "p2", "Party")[1]!.name).toBe("Party 2");
    for (const s of ["a", "b", "c", "a"]) l = addToPlaylist(l, "p1", s);
    expect(l[0]!.songIds).toEqual(["a", "b", "c"]);
    l = moveInPlaylist(l, "p1", "c", -2);
    expect(l[0]!.songIds).toEqual(["c", "a", "b"]);
    l = moveInPlaylist(l, "p1", "c", -1); // clamped
    expect(l[0]!.songIds).toEqual(["c", "a", "b"]);
    l = moveInPlaylist(l, "p1", "a", 5);
    expect(l[0]!.songIds).toEqual(["c", "b", "a"]);
    l = removeFromPlaylist(l, "p1", "b");
    expect(l[0]!.songIds).toEqual(["c", "a"]);
    const songs = [song("a"), song("c")];
    expect(playlistSongs(l[0]!, [...songs, song("zzz")]).map((s) => s.id)).toEqual(["c", "a"]);
    l = deletePlaylist(l, "p1");
    expect(l.map((p) => p.id)).toEqual(["p2"]);
  });
  it("sanitises stored playlists", () => {
    expect(sanitizePlaylists([{ id: "x", name: "X", songIds: ["a", "a", 3] }, { name: "no id" }, null])).toEqual([{ id: "x", name: "X", songIds: ["a"], createdAt: 0 }]);
    expect(sanitizePlaylists("junk")).toEqual([]);
  });
});

describe("stress fixture", () => {
  it("parses the ?stress size", () => {
    expect(stressCount("?stress=500")).toBe(500);
    expect(stressCount("?demo&stress")).toBe(500);
    expect(stressCount("?demo")).toBe(0);
    expect(stressCount("?stress=999999")).toBe(5000);
  });
  it("makes N independent virtual songs from the fixtures", () => {
    const dir = join(__dirname, "../../fixtures/charts");
    const base = readdirSync(dir)
      .filter((d) => !d.endsWith(".md"))
      .map((d) => ({ ...buildEntry({ id: d, folder: d, txt: readFileSync(join(dir, d, "song.txt"), "utf8") }), coverUrl: `/c/${d}.jpg` }));
    const list = makeStressSongs(base, 60);
    expect(list).toHaveLength(60);
    expect(new Set(list.map((s) => s.id)).size).toBe(60);
    expect(list.filter((s) => s.coverUrl).length).toBe(20);
    expect(list.filter((s) => !s.song.header.cover).length).toBe(40);
    expect(list[0]!.song).not.toBe(list[4]!.song);
    expect(list.some((s) => songLanguage(s) === "pl") && list.some((s) => songLanguage(s) === "en")).toBe(true);
    expect(list.some((s) => s.song.tracks.length >= 2)).toBe(true);
  });
});
