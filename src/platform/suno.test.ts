import { describe, expect, it } from "vitest";
import { classifySunoLink, clipJsonToInfo, fetchSunoInfoDirect, sunoId, sunoSongUrl } from "./suno";

const ID = "97a4391c-46fe-4b38-84c8-1cddb65a362e";

describe("platform/suno", () => {
  it("parses ids", () => {
    expect(sunoId(`https://suno.com/song/${ID.toUpperCase()}?sh=x`)).toBe(ID);
    expect(sunoId("https://suno.com/playlist/abc")).toBeUndefined();
  });
  it("maps clip JSON", () => {
    const info = clipJsonToInfo("u", ID, { id: ID, title: " Purrs Up! ", display_name: "komsky", image_large_url: "c.jpg", metadata: { prompt: "[Verse]\nla", duration: 151.4, tags: "surf" } });
    expect(info).toEqual({ url: "u", id: ID, title: "Purrs Up!", artist: "komsky", durationSec: 151.4, coverUrl: "c.jpg", hasLyrics: true, tags: "surf" });
  });
  it("never throws", async () => {
    const f = (async (u: string) => {
      if (u.includes(ID)) return new Response(JSON.stringify({ id: ID, title: "T" }), { status: 200 });
      throw new TypeError("Failed to fetch");
    }) as typeof fetch;
    const out = await fetchSunoInfoDirect([ID, "11111111-2222-4333-8444-555555555555", "nope"], f);
    expect(out[0].title).toBe("T");
    expect(out[1].code).toBe("suno-unreachable");
    expect(out[2].code).toBe("suno-bad-link");
  });
});

describe("classifySunoLink", () => {
  const PL = "11111111-2222-4333-8444-555555555555";
  it("tells songs, playlists and profiles apart", () => {
    expect(classifySunoLink(`https://suno.com/song/${ID}`)).toEqual({ kind: "song", url: `https://suno.com/song/${ID}`, id: ID });
    expect(classifySunoLink(ID)?.kind).toBe("song");
    expect(classifySunoLink("https://suno.com/s/AbCdEf123")).toEqual({ kind: "song", url: "https://suno.com/s/AbCdEf123", id: "https://suno.com/s/AbCdEf123" });
    expect(classifySunoLink(`https://suno.com/playlist/${PL.toUpperCase()}?sh=1`)).toMatchObject({ kind: "playlist", id: PL });
    expect(classifySunoLink(`app.suno.ai/playlist/${PL}/`)).toMatchObject({ kind: "playlist", id: PL });
    expect(classifySunoLink("https://suno.com/@party.host")).toMatchObject({ kind: "profile", id: "party.host" });
    expect(classifySunoLink("https://suno.com/@party_host?tab=songs")).toMatchObject({ kind: "profile", id: "party_host" });
    expect(classifySunoLink("suno.com/profile/partyhost")).toMatchObject({ kind: "profile", id: "partyhost" });
  });
  it("strips punctuation around pasted links and rejects the rest", () => {
    expect(classifySunoLink(`<https://suno.com/song/${ID}>,`)?.url).toBe(`https://suno.com/song/${ID}`);
    expect(classifySunoLink(`(https://suno.com/playlist/${PL}).`)?.kind).toBe("playlist");
    expect(classifySunoLink("https://example.com/@someone")).toBeNull();
    expect(classifySunoLink("https://suno.com/playlist/not-a-uuid")).toBeNull();
    expect(classifySunoLink("hello")).toBeNull();
    expect(classifySunoLink("  ")).toBeNull();
    expect(sunoSongUrl(ID)).toBe(`https://suno.com/song/${ID}`);
  });
});
