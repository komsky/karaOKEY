/**
 * TV remotes and media keys.
 *
 * HDMI-CEC remotes (via the TV / an adapter) and media keyboards on Windows arrive as ordinary
 * keydown events with these keys; they're mapped onto what the app understands:
 *
 *   MediaPlayPause            pause / resume on the sing screen ("p")
 *   BrowserBack / GoBack      Escape (back / close / pause)
 *   ContextMenu               the controller's Y action (F11: fullscreen on/off)
 *
 * Elsewhere MediaPlayPause is left alone (the OS may use it for other players).
 */
import { pressKey, sendKey, routeIs } from "./dispatch";
import { KEY_FOR } from "./gamepad";

export const REMOTE_KEYS: Record<string, string> = {
  BrowserBack: "Escape",
  GoBack: "Escape",
  ContextMenu: KEY_FOR.y,
};

/**
 * Map one remote/media keydown. Returns true when it was consumed (the caller then stops the
 * original event). Exported for tests.
 */
export function handleRemoteKey(e: Pick<KeyboardEvent, "key" | "repeat">): boolean {
  if (e.key === "MediaPlayPause") {
    if (!routeIs("sing")) return false;
    if (!e.repeat) sendKey("p");
    return true;
  }
  const to = REMOTE_KEYS[e.key];
  if (!to) return false;
  if (!e.repeat) pressKey(to);
  return true;
}

/** Install the window listener (capture, so it runs before screen handlers). Returns a disposer. */
export function installRemoteKeys(onUse?: () => void) {
  let suppressMenuUntil = 0;
  const onKey = (e: KeyboardEvent) => {
    if (!e.isTrusted) return; // our own synthetic keys
    if (!handleRemoteKey(e)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (e.key === "ContextMenu") suppressMenuUntil = performance.now() + 800;
    onUse?.();
  };
  const onMenu = (e: Event) => {
    if (performance.now() < suppressMenuUntil) e.preventDefault();
  };
  window.addEventListener("keydown", onKey, true);
  window.addEventListener("contextmenu", onMenu, true);
  return () => {
    window.removeEventListener("keydown", onKey, true);
    window.removeEventListener("contextmenu", onMenu, true);
  };
}
