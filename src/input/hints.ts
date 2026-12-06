/**
 * On-screen controller hints: a small corner overlay with button glyphs ("Ⓐ Select  Ⓑ Back"),
 * shown while a controller is in use and hidden again as soon as the keyboard or mouse is used.
 * Rendered as plain DOM in its own body-level container (a portal outside the React tree), so it
 * survives every route change and never takes focus.
 */
import { useRouter } from "../state/router";

type Glyph = "A" | "B" | "X" | "Y" | "LB" | "RB" | "LT" | "RT" | "Start";
type Hint = [Glyph, string];

const STR = {
  en: {
    select: "Select",
    back: "Back",
    close: "Close",
    tabs: "Tabs",
    fullscreen: "Fullscreen",
    resume: "Resume",
    continue: "Continue",
    pause: "Pause",
    guide: "Guide vocal",
    connected: "Controller connected",
    disconnected: "Controller disconnected",
  },
  pl: {
    select: "Wybierz",
    back: "Wstecz",
    close: "Zamknij",
    tabs: "Karty",
    fullscreen: "Pełny ekran",
    resume: "Wznów",
    continue: "Dalej",
    pause: "Pauza",
    guide: "Głos prowadzący",
    connected: "Kontroler podłączony",
    disconnected: "Kontroler odłączony",
  },
};
export type HintKey = keyof typeof STR.en;

/** Strings follow <html lang> (set by the i18n layer); English otherwise. */
export function hintText(k: HintKey): string {
  const lang = typeof document !== "undefined" && /^pl\b/i.test(document.documentElement.lang) ? "pl" : "en";
  return STR[lang][k];
}

/** Which hints fit the current screen (empty = hide). */
export function hintsFor(): Hint[] {
  const r = useRouter.getState().route.name;
  if (r === "editor") return [];
  if (r === "sing") {
    if (document.querySelector(".kst-overlay")) return [["A", hintText("select")], ["B", hintText("resume")]];
    return []; // keep the stage clean while singing
  }
  if (r === "results") return [["A", hintText("continue")]];
  if (document.querySelector("[data-nav-scope]")) return [["A", hintText("select")], ["B", hintText("close")]];
  const out: Hint[] = [["A", hintText("select")], ["B", hintText("back")]];
  if (r !== "setup") out.push(["LB", ""], ["RB", hintText("tabs")]);
  out.push(["Y", hintText("fullscreen")]);
  return out;
}

const CSS = `
.kin-hints{position:fixed;right:max(1.2vw,14px);bottom:max(1.4vh,12px);z-index:2147483000;display:flex;gap:1.1em;
  align-items:center;padding:.45em .9em;border-radius:999px;background:rgba(14,11,31,.78);color:#f4f1ff;
  font:600 clamp(12px,1.05vmin + 4px,20px)/1.2 Inter,system-ui,sans-serif;box-shadow:0 4px 18px rgba(0,0,0,.35);
  pointer-events:none;opacity:0;transform:translateY(6px);transition:opacity .2s ease,transform .2s ease}
.kin-hints.is-on{opacity:1;transform:none}
.kin-hint{display:inline-flex;align-items:center;gap:.4em;white-space:nowrap}
.kin-glyph{display:inline-grid;place-items:center;min-width:1.55em;height:1.55em;padding:0 .3em;border-radius:999px;
  font-size:.8em;font-weight:800;color:#0e0b1f;background:#cfc9e8}
.kin-glyph--A{background:#5dd36a}.kin-glyph--B{background:#ff5d58}.kin-glyph--X{background:#4d9bff}.kin-glyph--Y{background:#ffd23d}
.kin-glyph--LB,.kin-glyph--RB,.kin-glyph--LT,.kin-glyph--RT,.kin-glyph--Start{border-radius:.4em}
@media (prefers-reduced-motion: reduce){.kin-hints{transition:none}}
`;

export interface HintsOverlay {
  /** controller used: show (and refresh) the hints */
  show(): void;
  hide(): void;
  refresh(): void;
  readonly visible: boolean;
  dispose(): void;
}

export function createHintsOverlay(): HintsOverlay {
  const style = document.createElement("style");
  style.dataset.kin = "";
  style.textContent = CSS;
  document.head.appendChild(style);
  const el = document.createElement("div");
  el.className = "kin-hints";
  el.setAttribute("aria-hidden", "true");
  el.dataset.testid = "controller-hints";
  document.body.appendChild(el);

  let on = false;
  let last = "";
  let timer: ReturnType<typeof setInterval> | undefined;

  const render = () => {
    const hints = on ? hintsFor() : [];
    const key = JSON.stringify(hints);
    if (key !== last) {
      last = key;
      el.replaceChildren(
        ...hints.map(([g, label]) => {
          const h = document.createElement("span");
          h.className = "kin-hint";
          const glyph = document.createElement("span");
          glyph.className = `kin-glyph kin-glyph--${g}`;
          glyph.textContent = g;
          h.appendChild(glyph);
          if (label) h.appendChild(document.createTextNode(label));
          return h;
        }),
      );
    }
    el.classList.toggle("is-on", hints.length > 0);
  };
  const unRoute = useRouter.subscribe(() => setTimeout(render, 0));

  return {
    show() {
      on = true;
      render();
      // the pause menu / sheets open and close without a route change: re-check while shown
      timer ??= setInterval(render, 400);
    },
    hide() {
      if (!on) return;
      on = false;
      if (timer) clearInterval(timer);
      timer = undefined;
      render();
    },
    refresh: render,
    get visible() {
      return on && el.classList.contains("is-on");
    },
    dispose() {
      if (timer) clearInterval(timer);
      unRoute();
      el.remove();
      style.remove();
    },
  };
}
