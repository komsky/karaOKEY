import { describe, expect, it } from "vitest";
import { fmtDuration, matchFiles, normTitle, titleSimilarity } from "./match";

describe("import/match", () => {
  it("normalises Suno download names", () => {
    expect(normTitle("Purrs Up! (Hang Eighteen) (1).mp3")).toBe("purrs up hang eighteen");
    expect(normTitle("Zażółć Gęślą.WAV")).toBe("zazolc gesla");
  });

  it("scores titles", () => {
    expect(titleSimilarity("Purrs Up! (Hang Eighteen)", "Purrs Up! (Hang Eighteen).mp3")).toBe(1);
    expect(titleSimilarity("Neon Heart", "komsky - Neon Heart.mp3")).toBeGreaterThan(0.8);
    expect(titleSimilarity("Neon Heart", "Midnight Drive.mp3")).toBeLessThan(0.4);
  });

  it("pairs several files to several links by title, duration and id", () => {
    const links = [
      { key: "a", id: "aaaaaaaa-0000-4000-8000-000000000001", title: "Purrs Up! (Hang Eighteen)", durationSec: 151.2 },
      { key: "b", id: "bbbbbbbb-0000-4000-8000-000000000002", title: "Neon Heart", durationSec: 181 },
      { key: "c", id: "cccccccc-0000-4000-8000-000000000003", title: "Midnight Drive", durationSec: 200 },
      { key: "d", id: "dddddddd-0000-4000-8000-000000000004", title: "Untouched", durationSec: 99 },
    ];
    const files = [
      { key: "f1", name: "Neon Heart (1).mp3", durationSec: 181.4 },
      { key: "f2", name: "Purrs Up! (Hang Eighteen).mp3", durationSec: 151.1 },
      { key: "f3", name: "cccccccc-0000-4000-8000-000000000003_paid_wm.mp3" },
      { key: "f4", name: "random voice memo.wav", durationSec: 12 },
    ];
    const m = matchFiles(links, files);
    expect(m.get("a")).toMatchObject({ fileKey: "f2", reason: "title+duration" });
    expect(m.get("b")).toMatchObject({ fileKey: "f1", reason: "title+duration" });
    expect(m.get("c")).toMatchObject({ fileKey: "f3", reason: "id" });
    expect(m.has("d")).toBe(false);
  });

  it("rejects a title match whose length is way off when a better file exists", () => {
    const m = matchFiles(
      [{ key: "a", title: "Neon Heart", durationSec: 180 }],
      [
        { key: "short", name: "Neon Heart (radio edit).mp3", durationSec: 120 },
        { key: "full", name: "Neon Heart.mp3", durationSec: 180.2 },
      ],
    );
    expect(m.get("a")?.fileKey).toBe("full");
  });

  it("pairs a lone link with a lone file, and by duration without titles", () => {
    expect(matchFiles([{ key: "a" }], [{ key: "f", name: "x.mp3" }]).get("a")?.reason).toBe("only");
    expect(matchFiles([{ key: "a", durationSec: 100 }], [{ key: "f", name: "x.mp3", durationSec: 200 }]).size).toBe(0);
    const m = matchFiles(
      [{ key: "a", durationSec: 100 }, { key: "b", durationSec: 200 }],
      [{ key: "f", name: "x.mp3", durationSec: 200.4 }, { key: "g", name: "y.mp3", durationSec: 100.2 }],
    );
    expect(m.get("a")?.fileKey).toBe("g");
    expect(m.get("b")?.fileKey).toBe("f");
  });

  it("formats durations", () => {
    expect(fmtDuration(151.4)).toBe("2:31");
    expect(fmtDuration(undefined)).toBe("");
  });
});
