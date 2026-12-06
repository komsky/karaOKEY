/**
 * Spatial keyboard navigation for the 10-foot UI.
 * Arrow keys move focus to the nearest focusable element in that direction within
 * the active scope (top-most open modal, else the page). Enter activates (native).
 * Esc pops the top handler from the escape stack (modals), else goes back.
 */
import { useEffect, useRef } from "react";

const FOCUSABLE =
  'button:not([disabled]), [href], input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

type EscHandler = () => void;
const escStack: { id: number; fn: EscHandler }[] = [];
let escSeq = 1;

/** Register an Esc handler while mounted (modals, sheets). Latest wins. */
export function useEscape(fn: EscHandler, active = true) {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => {
    if (!active) return;
    const id = escSeq++;
    escStack.push({ id, fn: () => ref.current() });
    return () => {
      const i = escStack.findIndex((e) => e.id === id);
      if (i >= 0) escStack.splice(i, 1);
    };
  }, [active]);
}

export function activeScope(): HTMLElement {
  const modals = document.querySelectorAll<HTMLElement>("[data-nav-scope]");
  return modals.length ? modals[modals.length - 1] : document.body;
}

function visible(el: HTMLElement) {
  if (el.closest("[inert]") || el.closest('[aria-hidden="true"]')) return false;
  const r = el.getBoundingClientRect();
  if (r.width < 2 || r.height < 2) return false;
  const cs = getComputedStyle(el);
  return cs.visibility !== "hidden" && cs.display !== "none";
}

export function focusables(scope: HTMLElement = activeScope()) {
  return Array.from(scope.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
    (el) => visible(el) && !el.hasAttribute("data-nav-skip"),
  );
}

type Dir = "up" | "down" | "left" | "right";

function pick(from: HTMLElement, dir: Dir, cands: HTMLElement[]): HTMLElement | null {
  const a = from.getBoundingClientRect();
  const ax = a.left + a.width / 2;
  const ay = a.top + a.height / 2;
  let best: HTMLElement | null = null;
  let bestScore = Infinity;
  for (const el of cands) {
    if (el === from || el.contains(from) || from.contains(el)) continue;
    const b = el.getBoundingClientRect();
    const bx = b.left + b.width / 2;
    const by = b.top + b.height / 2;
    let primary: number;
    let secondary: number;
    let overlap: boolean;
    switch (dir) {
      case "right":
        primary = b.left - a.right;
        if (bx <= ax + 1) continue;
        secondary = Math.abs(by - ay);
        overlap = b.top < a.bottom && b.bottom > a.top;
        break;
      case "left":
        primary = a.left - b.right;
        if (bx >= ax - 1) continue;
        secondary = Math.abs(by - ay);
        overlap = b.top < a.bottom && b.bottom > a.top;
        break;
      case "down":
        primary = b.top - a.bottom;
        if (by <= ay + 1) continue;
        secondary = Math.abs(bx - ax);
        overlap = b.left < a.right && b.right > a.left;
        break;
      case "up":
        primary = a.top - b.bottom;
        if (by >= ay - 1) continue;
        secondary = Math.abs(bx - ax);
        overlap = b.left < a.right && b.right > a.left;
        break;
    }
    const score = Math.max(primary, -4) + secondary * (overlap ? 0.5 : 2.2) + (overlap ? 0 : 40);
    if (score < bestScore) {
      bestScore = score;
      best = el;
    }
  }
  return best;
}

export function focusEl(el: HTMLElement | null | undefined) {
  if (!el) return;
  el.focus({ preventScroll: true });
  el.scrollIntoView({ block: "nearest", inline: "nearest", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
}

/** Focus the scope's preferred element: [data-autofocus] or first focusable. */
export function focusFirst(scope: HTMLElement = activeScope()) {
  const pref = scope.querySelector<HTMLElement>("[data-autofocus]");
  if (pref && visible(pref)) return focusEl(pref);
  focusEl(focusables(scope)[0]);
}

function isTextField(el: Element | null): el is HTMLInputElement | HTMLTextAreaElement {
  if (!el) return false;
  if (el instanceof HTMLTextAreaElement) return true;
  if (el instanceof HTMLInputElement) return !["button", "checkbox", "radio", "range", "submit", "color", "file"].includes(el.type);
  return false;
}

export interface NavOptions {
  enabled: () => boolean;
  onBack: () => void;
}

/** Install the global key handler. Returns a disposer. */
export function installNav(opts: NavOptions) {
  const onKey = (e: KeyboardEvent) => {
    if (e.defaultPrevented || !opts.enabled()) return;
    const active = document.activeElement as HTMLElement | null;
    if (e.key === "Escape") {
      const top = escStack[escStack.length - 1];
      if (isTextField(active) && active.value && active.dataset.escClears !== undefined) return;
      e.preventDefault();
      if (top) top.fn();
      else opts.onBack();
      return;
    }
    if (e.key === "Tab" && !e.altKey && !e.ctrlKey && !e.metaKey) {
      // a modal scope keeps Tab inside it (no escaping into the page behind an open dialog)
      const scope = activeScope();
      if (scope === document.body || scope.getAttribute("aria-modal") !== "true") return;
      const cands = focusables(scope);
      if (!cands.length) return;
      const i = active ? cands.indexOf(active) : -1;
      const outside = !active || !scope.contains(active);
      const wrap = e.shiftKey ? i <= 0 : i === cands.length - 1;
      if (outside || wrap) {
        e.preventDefault();
        focusEl(e.shiftKey ? cands[cands.length - 1] : cands[0]);
      }
      return;
    }
    const dirs: Record<string, Dir> = { ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right" };
    const dir = dirs[e.key];
    if (!dir || e.altKey || e.ctrlKey || e.metaKey) return;
    if (active instanceof HTMLTextAreaElement) return;
    if (isTextField(active) && (dir === "left" || dir === "right")) {
      const t = active as HTMLInputElement;
      const atStart = t.selectionStart === 0 && t.selectionEnd === 0;
      const atEnd = t.selectionStart === t.value.length;
      if (!((dir === "left" && atStart) || (dir === "right" && atEnd))) return;
    }
    if (active instanceof HTMLInputElement && active.type === "range" && (dir === "left" || dir === "right")) return;
    if (active?.closest("[data-nav-own]")) return; // component handles its own arrows
    const scope = activeScope();
    const cands = focusables(scope);
    if (!cands.length) return;
    e.preventDefault();
    if (!active || active === document.body || !scope.contains(active)) {
      focusFirst(scope);
      return;
    }
    const next = pick(active, dir, cands);
    if (next) focusEl(next);
  };
  window.addEventListener("keydown", onKey);
  return () => window.removeEventListener("keydown", onKey);
}
