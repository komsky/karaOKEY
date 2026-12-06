import { describe, expect, it } from "vitest";
import { explainImportError } from "./errors";

// messages exactly as the analyzer (analyzer/src/karaokey_analyzer/suno.py) words them
const EXPIRED = "Your Suno sign-in has expired (Suno answered 401). Suno tokens only last about an hour: copy a fresh one from suno.com into Settings > Suno token, or attach the MP3 you downloaded from Suno to this link.";
const NO_TOKEN = "Suno only gives the song audio to signed-in users. Attach the MP3 you downloaded from Suno (Download > MP3) to this link and import again, or paste a fresh Suno token in Settings > Suno token.";
const DOWN = "Can't reach Suno (no connection). Check the internet connection or firewall and try again, or attach the MP3 you downloaded from Suno and paste the lyrics.";

describe("explainImportError", () => {
  it("classifies the analyzer's Suno errors", () => {
    expect(explainImportError(EXPIRED, true)).toMatchObject({ kind: "token-expired", attach: true, settings: true });
    expect(explainImportError(NO_TOKEN, true)).toMatchObject({ kind: "no-token", attach: true, settings: true });
    expect(explainImportError(DOWN, true)).toMatchObject({ kind: "unreachable", attach: true, settings: false });
    expect(explainImportError("boom", true).kind).toBe("other");
    expect(explainImportError(EXPIRED, false).attach).toBe(false);
  });
});
