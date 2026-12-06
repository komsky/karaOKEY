import { describe, expect, it } from "vitest";
import { clipJsonToInfo, fetchSunoInfoDirect, sunoId } from "./suno";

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
