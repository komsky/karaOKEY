/**
 * Controller + TV-remote input. One call in App: `useControllerInput()`.
 *
 * - gamepad.ts  Gamepad API polling and the button → key mapping (documented there)
 * - remote.ts   media / CEC remote keys (MediaPlayPause, BrowserBack, ContextMenu)
 * - dispatch.ts synthetic key events + the default actions they lack (click, tab switch, focus rescue)
 * - hints.ts    corner overlay with button glyphs while a controller is in use
 *
 * Known limits: every pad drives the same UI (no per-player pads in party mode); a synthetic key
 * press is not a browser "user activation", so in a plain browser tab the very first audio start
 * may still need a click/key — the desktop app (WebView2) doesn't gate audio that way.
 */
import { useEffect } from "react";
import { pressKey, rescueFocus, routeIs } from "./dispatch";
import { startGamepadPolling, type PadPress } from "./gamepad";
import { createHintsOverlay, hintText } from "./hints";
import { installRemoteKeys } from "./remote";
import { toast } from "../state/toasts";

export { pressKey, sendKey, isClickable, rescueFocus, cycleTab } from "./dispatch";
export { GamepadMapper, readPad, startGamepadPolling, KEY_FOR } from "./gamepad";
export { handleRemoteKey } from "./remote";

/** Route one pad press to a key (or drop it where it has no meaning). */
export function handlePadPress(p: PadPress) {
  // triggers only steer the guide vocal while singing (not in the pause menu: it would move the selection)
  if (p.control === "lt" || p.control === "rt") {
    if (!routeIs("sing") || document.querySelector(".kst-overlay")) return;
  }
  pressKey(p.key, { repeat: p.repeat });
}

/** Install everything; returns a disposer. */
export function installControllerInput() {
  const hints = createHintsOverlay();
  const disposePads = startGamepadPolling({
    onPress: (p) => {
      handlePadPress(p);
      hints.show();
      // the press may open/close a sheet or menu: refresh once the UI settled
      setTimeout(() => hints.refresh(), 120);
    },
    onConnect: () => {
      toast(hintText("connected"), "ok", 2600);
      hints.show();
    },
    onDisconnect: () => {
      toast(hintText("disconnected"), "info", 2600);
      const left = typeof navigator !== "undefined" && navigator.getGamepads ? Array.from(navigator.getGamepads()).some((g) => g && g.connected) : false;
      if (!left) hints.hide();
    },
  });
  const disposeRemote = installRemoteKeys();

  // the keyboard or mouse took over: hide the glyphs. Arrows on <body> rescue focus to the content.
  const onKey = (e: KeyboardEvent) => {
    if (!e.isTrusted) return;
    hints.hide();
    if (e.key.startsWith("Arrow") && !e.repeat && !e.altKey && !e.ctrlKey && !e.metaKey && rescueFocus()) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  };
  const onPointer = (e: Event) => {
    if (e.isTrusted) hints.hide();
  };
  window.addEventListener("keydown", onKey, true);
  window.addEventListener("pointerdown", onPointer, true);
  window.addEventListener("wheel", onPointer, { capture: true, passive: true });
  return () => {
    disposePads();
    disposeRemote();
    hints.dispose();
    window.removeEventListener("keydown", onKey, true);
    window.removeEventListener("pointerdown", onPointer, true);
    window.removeEventListener("wheel", onPointer, true);
  };
}

/** React hook for App: installs controller + remote input for the app's lifetime. */
export function useControllerInput() {
  useEffect(() => installControllerInput(), []);
}
