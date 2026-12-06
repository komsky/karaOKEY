/**
 * Turn controller / remote presses into the keyboard events the app already handles.
 *
 * Synthetic KeyboardEvents are dispatched on document.activeElement (bubbling, cancelable), so the
 * window-level handlers (spatial nav, the sing screen, results, the editor…) see exactly what a
 * keyboard would produce. Synthetic events don't trigger the browser's default actions, so the
 * ones that matter are re-created here: Enter / Space on a focused button, link or checkbox clicks
 * it — but only when no handler called preventDefault(), the same rule the browser follows.
 */
import { useRouter, isImmersive, type RouteName } from "../state/router";
import { focusFirst } from "../ui/nav";

const KEY_CODE: Record<string, string> = {
  Enter: "Enter",
  Escape: "Escape",
  " ": "Space",
  ArrowUp: "ArrowUp",
  ArrowDown: "ArrowDown",
  ArrowLeft: "ArrowLeft",
  ArrowRight: "ArrowRight",
  PageUp: "PageUp",
  PageDown: "PageDown",
  F11: "F11",
  p: "KeyP",
};
const LEGACY_CODE: Record<string, number> = { Enter: 13, Escape: 27, " ": 32, PageUp: 33, PageDown: 34, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, F11: 122, p: 80 };

export interface SentKey {
  target: EventTarget;
  event: KeyboardEvent;
  /** some handler called preventDefault() */
  handled: boolean;
}

function routeName(): RouteName {
  return useRouter.getState().route.name;
}

/** Dispatch keydown (+ keyup) for `key` on the focused element. */
export function sendKey(key: string, opts: { repeat?: boolean } = {}): SentKey {
  const a = document.activeElement;
  const target: EventTarget = a && document.contains(a) ? a : document.body;
  const init: KeyboardEventInit & { keyCode?: number; which?: number } = {
    key,
    code: KEY_CODE[key] ?? "",
    repeat: !!opts.repeat,
    bubbles: true,
    cancelable: true,
    composed: true,
  };
  const event = new KeyboardEvent("keydown", init);
  // a few old-style handlers read keyCode; it's read-only on the instance, so define it
  const code = LEGACY_CODE[key];
  if (code) {
    try {
      Object.defineProperty(event, "keyCode", { get: () => code });
      Object.defineProperty(event, "which", { get: () => code });
    } catch {
      /* ignore */
    }
  }
  target.dispatchEvent(event);
  if (!opts.repeat) {
    const up = new KeyboardEvent("keyup", { ...init, repeat: false });
    (document.activeElement ?? document.body).dispatchEvent(up);
  }
  return { target, event, handled: event.defaultPrevented };
}

/** Elements that Enter (A) activates. */
export function isClickable(el: unknown): el is HTMLElement {
  if (!(el instanceof HTMLElement) || !el.isConnected) return false;
  if ((el as HTMLButtonElement).disabled) return false;
  if (el instanceof HTMLButtonElement || el instanceof HTMLAnchorElement || el.tagName === "SUMMARY") return true;
  if (el instanceof HTMLInputElement) return ["checkbox", "radio", "button", "submit", "reset"].includes(el.type);
  return false;
}

/** Is focus nowhere useful (on <body>, or on an element that left the DOM)? */
export function focusLost() {
  const a = document.activeElement;
  return !a || a === document.body || a === document.documentElement || !document.contains(a);
}

/**
 * Focus safety: when focus fell back to <body> on a regular screen, the first arrow press puts it
 * on the first control of the main region (not the top bar) instead of moving "from nowhere".
 * Returns true when it moved focus (the arrow is then consumed).
 */
export function rescueFocus(): boolean {
  if (!focusLost() || isImmersive(routeName())) return false;
  const modal = document.querySelectorAll<HTMLElement>("[data-nav-scope]");
  const scope = modal.length ? modal[modal.length - 1] : document.querySelector<HTMLElement>("main[data-screen]");
  if (!scope) return false;
  focusFirst(scope);
  return !focusLost();
}

const TABS: RouteName[] = ["library", "party", "import", "settings"];

function currentTab(r: RouteName): RouteName | null {
  if (r === "nextUp" || r === "leaderboard") return "party";
  if (r === "micCheck") return "settings";
  return TABS.includes(r) ? r : null;
}

/** LB / RB: previous / next top-bar tab (no-op in modals, the wizard and immersive screens). */
export function cycleTab(dir: -1 | 1): boolean {
  const cur = currentTab(routeName());
  if (!cur || document.querySelector("[data-nav-scope]")) return false;
  const next = TABS[(TABS.indexOf(cur) + dir + TABS.length) % TABS.length];
  useRouter.getState().tab({ name: next } as { name: "library" });
  // land in the new screen's content once it rendered
  setTimeout(() => {
    const main = document.querySelector<HTMLElement>("main[data-screen]");
    const a = document.activeElement;
    if (main && (focusLost() || a?.closest(".topbar"))) focusFirst(main);
  }, 80);
  return true;
}

/**
 * Press a key "like a keyboard would", with the default actions synthetic events lack:
 * Enter/Space click a focused button, PageUp/PageDown switch tabs, arrows rescue lost focus.
 */
export function pressKey(key: string, opts: { repeat?: boolean } = {}): SentKey | null {
  if (key.startsWith("Arrow") && !opts.repeat && rescueFocus()) return null;
  const sent = sendKey(key, opts);
  if (sent.handled || opts.repeat) return sent;
  const t = sent.target;
  if (key === "Enter" && isClickable(t)) t.click();
  else if (key === " " && isClickable(t) && !(t instanceof HTMLAnchorElement)) t.click();
  else if (key === "PageUp" || key === "PageDown") cycleTab(key === "PageUp" ? -1 : 1);
  return sent;
}

export const routeIs = (name: RouteName) => routeName() === name;
