import { describe, expect, it, vi } from "vitest";
import { hasLongLivedSunoLogin, isSignInCancelled, isSunoSignedIn, signInToSuno } from "./signin";
import { webPlatform } from "../../platform/web";
import { SUNO_SIGN_IN_DESKTOP_ONLY } from "../../platform/common";

describe("Sign in to Suno", () => {
  it("stores the cookie header from the platform", async () => {
    const save = vi.fn();
    const res = await signInToSuno({ sunoSignIn: async () => " __client=c; __session=a.b.c " }, save);
    expect(res).toEqual({ ok: true });
    expect(save).toHaveBeenCalledWith("__client=c; __session=a.b.c");
  });

  it("treats a closed window as cancelled and keeps the old token", async () => {
    const save = vi.fn();
    const res = await signInToSuno({ sunoSignIn: () => Promise.reject("sign-in cancelled") }, save);
    expect(res).toEqual({ ok: false, cancelled: true, message: "sign-in cancelled" });
    expect(save).not.toHaveBeenCalled();
  });

  it("reports other errors and empty answers", async () => {
    const save = vi.fn();
    const err = await signInToSuno({ sunoSignIn: () => Promise.reject(new Error("could not open the window")) }, save);
    expect(err).toEqual({ ok: false, cancelled: false, message: "could not open the window" });
    const empty = await signInToSuno({ sunoSignIn: async () => "  " }, save);
    expect(empty.ok).toBe(false);
    expect(save).not.toHaveBeenCalled();
  });

  it("the browser build says it needs the desktop app", async () => {
    await expect(webPlatform.sunoSignIn!()).rejects.toThrow(/only in the desktop app/);
    const save = vi.fn();
    const res = await signInToSuno(webPlatform, save);
    expect(res).toEqual({ ok: false, cancelled: false, message: SUNO_SIGN_IN_DESKTOP_ONLY });
    expect((await signInToSuno({}, save)).ok).toBe(false);
    expect(save).not.toHaveBeenCalled();
  });

  it("signed-in state from the stored token", () => {
    expect(isSunoSignedIn("")).toBe(false);
    expect(isSunoSignedIn("   ")).toBe(false);
    expect(isSunoSignedIn(undefined)).toBe(false);
    expect(isSunoSignedIn("eyJ.a.b")).toBe(true);
    expect(hasLongLivedSunoLogin("__client=c; __session=a.b.c")).toBe(true);
    expect(hasLongLivedSunoLogin("__session=a.b.c; __client=c")).toBe(true);
    expect(hasLongLivedSunoLogin("eyJ.a.b")).toBe(false);
    expect(hasLongLivedSunoLogin("__client_uat=123; __session=a.b.c")).toBe(false);
    expect(isSignInCancelled("Sign-in cancelled")).toBe(true);
  });
});
