import { describe, expect, it, vi } from "vitest";

vi.mock("../../deps", () => ({ platform: { kind: "web" } }));

import { parseLinks } from "./sources";
import { buildRows } from "./SunoForm";

const A = "97a4391c-46fe-4b38-84c8-1cddb65a362e";
const B = "1a2b3c4d-1111-4222-8333-444455556666";
const C = "00000000-0000-4000-8000-000000000003";
const PL = "11111111-2222-4333-8444-555555555555";

describe("import link parsing", () => {
  it("splits a pasted blob into songs, playlists and profiles", () => {
    const text = [
      `https://suno.com/song/${A}`,
      `https://suno.com/song/${B} https://suno.com/song/${A.toUpperCase()}`, // space separated + duplicate
      `https://suno.com/playlist/${PL}, https://suno.com/@party.host`,
      `https://suno.com/playlist/${PL}?sh=x`, // same playlist again
      "https://example.com/nope just-words",
      "https://suno.com/@Party.Host", // same profile, other case
    ].join("\n");
    const r = parseLinks(text);
    expect(r.valid).toEqual([`https://suno.com/song/${A}`, `https://suno.com/song/${B}`]);
    expect(r.collections.map((c) => [c.kind, c.id])).toEqual([
      ["playlist", PL],
      ["profile", "party.host"],
    ]);
    expect(r.invalid).toBe(2);
  });

  it("is empty for empty input", () => {
    expect(parseLinks("  \n ")).toEqual({ valid: [], invalid: 0, collections: [] });
  });

  it("builds one row per song: links first, then playlist songs, no duplicates", () => {
    const { valid, collections } = parseLinks(`https://suno.com/song/${A}\nhttps://suno.com/playlist/${PL}\nhttps://suno.com/@host`);
    const rows = buildRows(
      valid,
      { [A]: { url: valid[0], id: A, title: "Alpha" } },
      collections,
      {
        [collections[0].url]: {
          url: collections[0].url,
          kind: "playlist",
          title: "Party",
          clips: [
            { url: "x", id: A, title: "Alpha again" },
            { url: "y", id: C.toUpperCase(), title: "Gamma", coverUrl: "c.jpg" },
            { url: "z", title: "no id" },
          ],
        },
        [collections[1].url]: "loading",
      },
    );
    expect(rows.map((r) => [r.id, r.info?.title, r.from])).toEqual([
      [A, "Alpha", undefined],
      [C, "Gamma", "Party"],
    ]);
    expect(rows[1].url).toBe(`https://suno.com/song/${C}`);
  });
});
