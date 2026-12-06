/**
 * "Sign in to Suno" (Settings > Suno): the desktop app opens a suno.com sign-in window and hands back a Cookie
 * header (`__client=...; __session=...`) that is stored as the `sunoToken` setting. The analyzer refreshes
 * short-lived session tokens from the long-lived `__client` cookie, so the user signs in once.
 */
import type { Platform } from "../../platform/types";
import { SUNO_SIGN_IN_DESKTOP_ONLY } from "../../platform/common";

export type SunoSignInResult = { ok: true } | { ok: false; cancelled: boolean; message: string };

/** Signed in = any stored Suno credential (from the sign-in window or pasted by hand under Advanced). */
export function isSunoSignedIn(token: string | null | undefined): boolean {
  return !!token?.trim();
}

/** The stored value came from the sign-in window / a full cookie (long-lived), not a bare ~1 h session JWT. */
export function hasLongLivedSunoLogin(token: string | null | undefined): boolean {
  return /(^|;\s*)__client(_(?!uat)[^=]*)?=\s*[^;\s]/.test(token ?? "");
}

export function isSignInCancelled(message: string): boolean {
  return /sign-in cancelled/i.test(message);
}

/**
 * Run the platform sign-in and store the result with `save` (the settings store). Never throws: closing the
 * window is `{ ok: false, cancelled: true }` (show nothing), anything else carries the error message.
 */
export async function signInToSuno(
  p: Pick<Platform, "sunoSignIn">,
  save: (token: string) => void,
): Promise<SunoSignInResult> {
  if (!p.sunoSignIn) return { ok: false, cancelled: false, message: SUNO_SIGN_IN_DESKTOP_ONLY };
  try {
    const token = (await p.sunoSignIn()).trim();
    if (!token) return { ok: false, cancelled: false, message: "Suno did not return a sign-in" };
    save(token);
    return { ok: true };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return { ok: false, cancelled: isSignInCancelled(message), message };
  }
}
