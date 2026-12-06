import { describe, expect, it } from "vitest";
import { parseRecordingName, recordingFileName } from "./recordings-common";

describe("recording file names", () => {
  it("round-trips date, singer and kind", () => {
    const t = new Date(2026, 11, 6, 21, 30, 5).getTime();
    const v = recordingFileName(t, "Ania K", "voice", "webm");
    const m = recordingFileName(t, "Ania K", "mix", "wav");
    expect(v).toBe("2026-12-06_213005-Ania K.webm");
    expect(m).toBe("2026-12-06_213005-Ania K-mix.wav");
    expect(parseRecordingName(v)).toEqual({ createdAt: t, singer: "Ania K", kind: "voice", ext: "webm" });
    expect(parseRecordingName(m)).toMatchObject({ singer: "Ania K", kind: "mix", ext: "wav" });
  });
  it("sanitises names and ignores foreign files", () => {
    expect(recordingFileName(0, 'a/b:c*"', "voice", "webm")).toMatch(/-a_b_c__\.webm$/);
    expect(parseRecordingName("notes.txt")).toBeNull();
    expect(parseRecordingName("take1.webm")).toBeNull();
  });
});
