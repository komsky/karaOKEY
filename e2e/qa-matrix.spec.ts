import { mkdirSync, writeFileSync } from "node:fs";
import { test, expect, fastForward, horizontalOverflow, type Page } from "./fixtures";
import { loadLanguage, translate, type Lang, type MsgKey } from "../src/i18n";
import { createTournament, reportLeg, type Tournament } from "../src/party/tournament";

/**
 * @qa matrix: every main screen x language (en, pl) x viewport (720p, 1080p, and a 4K TV at Windows scaling 100%
 * (3840x2160 CSS px) and 200% (1920x1080 CSS px, deviceScaleFactor 2)). Each screen is screenshot to
 * e2e/artifacts/qa/<lang>-<w>x<h>[@2x]-<screen>.png and audited automatically:
 *   - no horizontal overflow
 *   - no clipped text (overflow hidden/clip and scrollWidth > clientWidth, unless it ellipsizes or line-clamps by design)
 *     and no text spilling out of a squeezed box (overflow visible, scrollWidth > clientWidth)
 *   - no overlapping interactive elements
 *   - every button has an accessible name
 *   - focus ring visible on Tab
 *   - no console errors or warnings (React key warnings etc.)
 *   - text contrast >= 4.5:1 (3:1 for large text), sampled from computed colors
 *   - font size >= 14px at 1280x720 (10-foot UI)
 *   - toasts never cover screen content (they dock in the top bar)
 * Slow (a few minutes): excluded from `pnpm e2e`, run it with `pnpm e2e:qa`.
 */

const OUT = process.env.QA_SCREENS_DIR ?? "e2e/artifacts/qa";
const LANGS: Lang[] = ["en", "pl"];
const VIEWPORTS: { width: number; height: number; dsf?: number }[] = [
  { width: 1280, height: 720 },
  { width: 1920, height: 1080 },
  { width: 3840, height: 2160 }, // 4K TV, Windows scaling 100%
  { width: 1920, height: 1080, dsf: 2 }, // 4K TV, Windows scaling 200%
];
const vpTag = (vp: { width: number; height: number; dsf?: number }) => `${vp.width}x${vp.height}${vp.dsf && vp.dsf !== 1 ? `@${vp.dsf}x` : ""}`;

const SINGERS = [
  { id: "p-ada", name: "Ada", color: "#FF3D8B", difficulty: "easy", channel: 0 },
  { id: "p-bob", name: "Bob", color: "#3DE0FF", difficulty: "normal", channel: 0 },
  { id: "p-cy", name: "Cy", color: "#FFC53D", difficulty: "hard", channel: 0 },
  { id: "p-dee", name: "Dee", color: "#7CF0A9", difficulty: "easy", channel: 0 },
];
const OPTS = { linesPerTurn: 2, mics: 1, blindScope: "sections", blindBonus: 1.5, target: 5000, raceTeams: false, wheelFresh: true, wheelSinger: true };
const perf = (p: (typeof SINGERS)[number], total: number, team?: string) => ({ playerId: p.id, name: p.name, color: p.color, total, maxCombo: 3, team });
const HISTORY = [
  { id: "h1", songId: "x1", title: "Neon Kettle", artist: "Fixture Band", at: 1, mode: "classic", perfs: [perf(SINGERS[0], 7420)] },
  { id: "h2", songId: "x2", title: "Rocket Sauce", artist: "Fixture Crew", at: 2, mode: "blind", blindBonus: 1.5, perfs: [{ ...perf(SINGERS[1], 8100), raw: 6400 }] },
  {
    id: "h3",
    songId: "x4",
    title: "Mała Chmurka",
    artist: "Fixture Chór",
    at: 3,
    mode: "passmic",
    teams: { A: 3900, B: 3350 },
    perfs: [perf(SINGERS[0], 2100, "A"), perf(SINGERS[2], 1800, "A"), perf(SINGERS[1], 1900, "B"), perf(SINGERS[3], 1450, "B")],
  },
];

/** a 6-singer tournament mid-way: byes, a decided quarter-final, an undecided final ("Wolny los", "Jeszcze nie wiadomo") */
function tournamentNight() {
  const six = [...SINGERS, { id: "p-eli", name: "Eli", color: "#A98BFF", difficulty: "easy", channel: 0 }, { id: "p-fox", name: "Foxtrot-Maximilian", color: "#FF8A3D", difficulty: "easy", channel: 0 }];
  let t: Tournament = createTournament(six.map((s) => s.id), { mics: 1, seeding: "random", pick: "host", id: "tq", now: 1 });
  const history: Record<string, unknown>[] = [];
  const leg = (m: string, id: string, total: number) => {
    t = reportLeg(t, m, id, { total, line: 0.6 });
    const p = six.find((s) => s.id === id)!;
    history.push({ id: `t${history.length}`, songId: "x1", title: "Neon Kettle", artist: "Fixture Band", at: 1000 + history.length, mode: "tournament", sing: "solo", match: m, perfs: [perf(p, total)] });
  };
  for (const m of t.matches.filter((x) => x.round === 0 && x.a && x.b)) {
    leg(m.id, m.a!, 5400);
    leg(m.id, m.b!, 6100);
  }
  return { players: six, queue: [], history, mode: "tournament", opts: { ...OPTS, tourMics: 1, tourSeeding: "scores", tourPick: "host" }, teamOf: {}, tournament: t };
}

// catalogs other than English load lazily (src/i18n): load them before the specs translate names
test.beforeAll(() => Promise.all(LANGS.map((l) => loadLanguage(l))));

type Issue = { screen: string; kind: string; detail: string };

/** In-page audit. Returns problems as strings "kind|detail". Kept self-contained: it runs in the browser. */
function auditInPage(opts: { minFont: number; contrast: boolean }): string[] {
  const out: string[] = [];
  const desc = (el: Element) => {
    const cls = typeof (el as HTMLElement).className === "string" ? (el as HTMLElement).className.trim().split(/\s+/).slice(0, 2).join(".") : "";
    const txt = (el.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 40);
    return `${el.tagName.toLowerCase()}${cls ? "." + cls : ""}${txt ? ` "${txt}"` : ""}`;
  };
  const scopes = document.querySelectorAll<HTMLElement>("[data-nav-scope]");
  const scope: HTMLElement = scopes.length ? scopes[scopes.length - 1] : document.body;
  const shown = (el: HTMLElement) => {
    if (el.closest("[inert]")) return false;
    const closed = el.closest("details:not([open])");
    if (closed && !el.closest("summary")) return false; // folded away (content-visibility: the box still measures)
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    const cs = getComputedStyle(el);
    if (cs.visibility === "hidden" || cs.display === "none") return false;
    let o = 1;
    for (let p: HTMLElement | null = el; p; p = p.parentElement) o *= Number(getComputedStyle(p).opacity);
    return o > 0.05;
  };
  /** visible rect after ancestor clipping (scroll containers etc.) */
  const clipRect = (el: HTMLElement) => {
    const r = el.getBoundingClientRect();
    let l = Math.max(r.left, 0),
      t = Math.max(r.top, 0),
      rr = Math.min(r.right, innerWidth),
      b = Math.min(r.bottom, innerHeight);
    for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
      const cs = getComputedStyle(p);
      if (cs.overflowX !== "visible" || cs.overflowY !== "visible") {
        const pr = p.getBoundingClientRect();
        l = Math.max(l, pr.left);
        t = Math.max(t, pr.top);
        rr = Math.min(rr, pr.right);
        b = Math.min(b, pr.bottom);
      }
    }
    return { l, t, r: rr, b, w: rr - l, h: b - t };
  };
  const hasOwnText = (el: Element) => Array.from(el.childNodes).some((n) => n.nodeType === 3 && (n.textContent ?? "").trim().length > 0);
  const all = Array.from(scope.querySelectorAll<HTMLElement>("*")).filter((el) => !(el instanceof SVGElement) && !el.closest("svg"));

  // 1. clipped text
  for (const el of all) {
    if (!hasOwnText(el) || !shown(el)) continue;
    const cs = getComputedStyle(el);
    const clipsX = cs.overflowX === "hidden" || cs.overflowX === "clip";
    const clipsY = cs.overflowY === "hidden" || cs.overflowY === "clip";
    if (!clipsX && !clipsY) {
      // visible overflow: text spilling out of its own box (a squeezed button or label)
      if (cs.display !== "inline" && el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 2 && !el.closest("[data-hscroll]"))
        out.push(`text-spill|${desc(el)} (${el.scrollWidth}>${el.clientWidth})`);
      continue;
    }
    if (cs.textOverflow === "ellipsis" || (cs as unknown as Record<string, string>).webkitLineClamp !== "none" && (cs as unknown as Record<string, string>).webkitLineClamp) continue;
    if (el.closest("[data-clip-ok]")) continue;
    if (clipsX && el.scrollWidth > el.clientWidth + 1) out.push(`clipped-text|${desc(el)} (${el.scrollWidth}>${el.clientWidth})`);
    else if (clipsY && el.scrollHeight > el.clientHeight + 2) out.push(`clipped-text|${desc(el)} (h ${el.scrollHeight}>${el.clientHeight})`);
  }

  // 2. interactive elements: names + overlap
  const INTER = 'button, a[href], input:not([type="hidden"]), select, textarea, [role="button"], [role="radio"], [role="switch"], [role="tab"], [role="menuitem"], [role="slider"], [role="checkbox"]';
  const inter = Array.from(scope.querySelectorAll<HTMLElement>(INTER)).filter((el) => shown(el) && !el.closest('[aria-hidden="true"]'));
  const accName = (el: HTMLElement): string => {
    const lab = el.getAttribute("aria-label");
    if (lab?.trim()) return lab.trim();
    const by = el.getAttribute("aria-labelledby");
    if (by) {
      const s = by
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent ?? "")
        .join(" ")
        .trim();
      if (s) return s;
    }
    if (el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement) {
      if (el.labels && el.labels.length) return Array.from(el.labels).map((l) => l.textContent).join(" ").trim();
      if (el.placeholder) return el.placeholder;
      if (el instanceof HTMLInputElement && (el.type === "button" || el.type === "submit")) return el.value;
    }
    const txt = (el.innerText ?? el.textContent ?? "").trim();
    if (txt) return txt;
    const img = el.querySelector("img[alt], svg title, [aria-label]");
    if (img) return (img.getAttribute("alt") ?? img.getAttribute("aria-label") ?? img.textContent ?? "").trim();
    return (el.getAttribute("title") ?? "").trim();
  };
  for (const el of inter) if (!accName(el)) out.push(`no-name|${desc(el)} ${el.outerHTML.slice(0, 80)}`);
  const rects = inter.map((el) => ({ el, r: clipRect(el) })).filter((x) => x.r.w > 2 && x.r.h > 2);
  for (let i = 0; i < rects.length; i++)
    for (let j = i + 1; j < rects.length; j++) {
      const a = rects[i],
        b = rects[j];
      if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
      const w = Math.min(a.r.r, b.r.r) - Math.max(a.r.l, b.r.l);
      const h = Math.min(a.r.b, b.r.b) - Math.max(a.r.t, b.r.t);
      if (w > 4 && h > 4) out.push(`overlap|${desc(a.el)} x ${desc(b.el)} (${Math.round(w)}x${Math.round(h)})`);
    }

  // 3. text: font size + contrast
  const parse = (c: string): [number, number, number, number] | null => {
    const m = /rgba?\(([^)]+)\)/.exec(c);
    if (!m) return null;
    const p = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
    return [p[0], p[1], p[2], p.length > 3 ? p[3] : 1];
  };
  const lum = ([r, g, b]: number[]) => {
    const f = (v: number) => {
      v /= 255;
      return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  };
  const APP_BG: [number, number, number] = [14, 11, 31];
  /** effective background under el: blend translucent backgrounds over the app's dark backdrop */
  const bgOf = (el: HTMLElement): [number, number, number] | null => {
    const layers: [number, number, number, number][] = [];
    for (let p: HTMLElement | null = el; p; p = p.parentElement) {
      const cs = getComputedStyle(p);
      if (cs.backgroundImage !== "none") return null; // text over an image/gradient: not sampled
      const c = parse(cs.backgroundColor);
      if (c && c[3] > 0) {
        layers.push(c);
        if (c[3] >= 0.99) break;
      }
    }
    let base: [number, number, number] = APP_BG;
    for (let i = layers.length - 1; i >= 0; i--) {
      const [r, g, b, a] = layers[i];
      base = [r * a + base[0] * (1 - a), g * a + base[1] * (1 - a), b * a + base[2] * (1 - a)];
    }
    return base;
  };
  const tiny = new Map<string, string>();
  for (const el of all) {
    if (!hasOwnText(el) || !shown(el)) continue;
    const r = clipRect(el);
    if (r.w < 2 || r.h < 2) continue; // scrolled away or off-screen
    const cs = getComputedStyle(el);
    const fs = parseFloat(cs.fontSize);
    if (opts.minFont && fs < opts.minFont - 0.25) {
      const k = `${desc(el).slice(0, 60)} ${fs.toFixed(1)}px`;
      tiny.set(k, `tiny-font|${k}`);
    }
    if (!opts.contrast) continue;
    if (el.closest("button:disabled, [aria-disabled='true'], .is-disabled, [disabled]")) continue; // WCAG: inactive UI is exempt
    const fg = parse(cs.color);
    const bg = bgOf(el);
    if (!fg || !bg || fg[3] < 0.02) continue; // transparent fill: gradient text (background-clip: text)
    let alpha = fg[3];
    let fading = false;
    for (let p: HTMLElement | null = el; p; p = p.parentElement) {
      alpha *= Number(getComputedStyle(p).opacity);
      if (
        p.getAnimations().some((an) => {
          const fx = an.effect as KeyframeEffect | null;
          return an.playState === "running" && fx?.getTiming().iterations !== Infinity && fx?.getKeyframes().some((k) => "opacity" in k);
        })
      )
        fading = true;
    }
    if (fading) continue; // mid fade/transition (lyric lines swapping): sampled colors are not the resting ones
    const fgc = [fg[0] * alpha + bg[0] * (1 - alpha), fg[1] * alpha + bg[1] * (1 - alpha), fg[2] * alpha + bg[2] * (1 - alpha)];
    const L1 = lum(fgc),
      L2 = lum(bg);
    const ratio = (Math.max(L1, L2) + 0.05) / (Math.min(L1, L2) + 0.05);
    const large = fs >= 24 || (fs >= 18.66 && Number(cs.fontWeight) >= 700);
    const need = large ? 3 : 4.5;
    if (ratio < need - 0.05) out.push(`contrast|${desc(el)} ${ratio.toFixed(2)}:1 < ${need} (fg ${cs.color})`);
  }
  out.push(...tiny.values());

  // 4. toasts never sit on screen content (the top bar they dock in is chrome)
  for (const toast of Array.from(document.querySelectorAll<HTMLElement>(".k-toast"))) {
    const tr = toast.getBoundingClientRect();
    for (const el of Array.from(document.querySelectorAll<HTMLElement>("main *, [role=dialog] *"))) {
      if (el.closest(".k-toasts, .topbar") || el instanceof SVGElement || el.closest("svg")) continue;
      if (!(hasOwnText(el) || el.matches(INTER)) || !shown(el)) continue;
      const r = clipRect(el);
      const w = Math.min(r.r, tr.right) - Math.max(r.l, tr.left);
      const h = Math.min(r.b, tr.bottom) - Math.max(r.t, tr.top);
      if (w > 4 && h > 4) out.push(`toast-cover|${desc(toast)} covers ${desc(el)} (${Math.round(w)}x${Math.round(h)})`);
    }
  }
  return out;
}

/** Tab once and check the focused element shows a visible focus indicator. */
async function focusRingIssue(page: Page): Promise<string | null> {
  await page.keyboard.press("Tab");
  // from the last control Tab leaves the page (browser chrome); a second Tab comes back to the first one
  if (await page.evaluate(() => document.activeElement === document.body || !document.activeElement)) await page.keyboard.press("Tab");
  await page.waitForTimeout(150);
  return page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    if (!el || el === document.body) return "focus|Tab focused nothing";
    const pick = () => {
      const cs = getComputedStyle(el);
      return [cs.outlineStyle, cs.outlineWidth, cs.outlineColor, cs.boxShadow, cs.borderColor, cs.backgroundColor, cs.transform, cs.color].join("|");
    };
    const cs = getComputedStyle(el);
    const outline = cs.outlineStyle !== "none" && parseFloat(cs.outlineWidth) >= 2;
    if (outline || cs.boxShadow !== "none") return null;
    const focused = pick();
    el.blur();
    const blurred = pick();
    el.focus({ preventScroll: true });
    if (focused !== blurred) return null;
    const cls = typeof el.className === "string" ? el.className : "";
    return `focus|no visible focus style on ${el.tagName.toLowerCase()}.${cls.split(/\s+/).slice(0, 2).join(".")} "${(el.textContent ?? "").trim().slice(0, 30)}"`;
  });
}

class Auditor {
  issues: Issue[] = [];
  warnings: string[] = [];
  constructor(
    readonly page: Page,
    readonly lang: Lang,
    readonly vp: { width: number; height: number; dsf?: number },
  ) {
    page.on("console", (m) => {
      if (m.type() === "warning" || m.type() === "error") {
        const s = m.text();
        if (/favicon|Download the React DevTools|\[vite\]|GPU stall|WebGL|ReadPixels|Automatic fallback to software/i.test(s)) return;
        this.warnings.push(`${m.type()}: ${s.slice(0, 200)}`);
      }
    });
  }
  t = (key: MsgKey, vars?: Record<string, string | number>) => translate(this.lang, key, vars);
  async check(screen: string, o: { focus?: boolean; contrast?: boolean } = {}) {
    const { page, vp, lang } = this;
    await page.waitForTimeout(450);
    mkdirSync(OUT, { recursive: true });
    await page.screenshot({ path: `${OUT}/${lang}-${vpTag(vp)}-${screen}.png` });
    const add = (kind: string, detail: string) => this.issues.push({ screen, kind, detail });
    for (const h of await horizontalOverflow(page)) add("h-overflow", h);
    const minFont = vp.width === 1280 ? 14 : 0;
    for (const s of await page.evaluate(auditInPage, { minFont, contrast: o.contrast !== false })) {
      const i = s.indexOf("|");
      add(s.slice(0, i), s.slice(i + 1));
    }
    if (o.focus !== false) {
      const f = await focusRingIssue(page);
      if (f) add("focus", f.slice(6));
    }
    for (const w of this.warnings.splice(0)) add("console", w);
  }
  /** write the issues next to the screenshots (issues-<lang>-<vp>-<part>.json) and fail softly if there are any */
  finish(part: string) {
    mkdirSync(OUT, { recursive: true });
    writeFileSync(`${OUT}/issues-${this.lang}-${vpTag(this.vp)}-${part}.json`, JSON.stringify(this.issues, null, 1));
    expect.soft(this.issues.map((i) => `${i.screen} ${i.kind}: ${i.detail}`), "QA issues").toEqual([]);
  }
}

async function seed(page: Page, lang: Lang, party: Record<string, unknown> | null) {
  await page.addInitScript(
    ([l, p]) => {
      localStorage.setItem("karaokey.uiLang", l as string);
      if (p && !sessionStorage.getItem("qa-seeded")) {
        sessionStorage.setItem("qa-seeded", "1");
        localStorage.setItem("karaokey:party", JSON.stringify({ state: p, version: 0 }));
      }
    },
    [lang, party] as const,
  );
}

async function openLibrary(page: Page, a: Auditor) {
  await page.goto("/?demo");
  await expect(page.getByRole("list", { name: a.t("lib.songs" as MsgKey) }).getByRole("button")).toHaveCount(4, { timeout: 20_000 });
}
const nav = (page: Page, a: Auditor, key: MsgKey) =>
  page.getByRole("navigation", { name: a.t("nav.main") }).getByRole("button", { name: a.t(key), exact: true });
const card = (page: Page, title: string) => page.locator("[data-screen=library]").getByRole("button", { name: new RegExp(`^${title}\\b`) }).first();

async function openSheet(page: Page, title: string) {
  await card(page, title).click();
  const sheet = page.getByRole("dialog");
  await expect(sheet.getByRole("heading", { name: title, level: 2 })).toBeVisible();
  return sheet;
}

async function waitPhase(page: Page, phase: string | RegExp, timeout = 25_000) {
  await expect(page.locator(".kst-root")).toHaveAttribute("data-phase", phase, { timeout });
}

async function quitSing(page: Page, a: Auditor) {
  await page.keyboard.press("Escape");
  await waitPhase(page, "paused");
  await page.getByRole("menuitem", { name: a.t("pause.quit") }).click();
  await expect(page.locator("[data-screen=library]")).toBeVisible();
}

for (const lang of LANGS)
  for (const vp of VIEWPORTS) {
    test.describe(`@qa ${lang} ${vpTag(vp)}`, () => {
      test.use({ viewport: { width: vp.width, height: vp.height }, deviceScaleFactor: vp.dsf ?? 1, allowConsole: [/.*/] });

      test("wizard, settings, mic check, import", async ({ page }) => {
        test.setTimeout(180_000);
        const a = new Auditor(page, lang, vp);
        await seed(page, lang, null);
        await page.goto("/?demo&setup");
        const wiz = page.locator("[data-screen=setup]");
        await expect(wiz).toBeVisible({ timeout: 20_000 });
        // the wizard is lazy: <main data-screen=setup> shows before its step list (counting then found 0 steps
        // and silently skipped the whole wizard)
        const stepList = wiz.getByRole("list", { name: a.t("wiz.steps") });
        await expect(stepList.getByRole("listitem").first()).toBeVisible({ timeout: 20_000 });
        const steps = await stepList.getByRole("listitem").count();
        expect(steps).toBeGreaterThan(3);
        for (let i = 0; i < steps; i++) {
          await a.check(`wizard-${i + 1}`);
          if (i === steps - 1) break;
          await wiz.locator(".wiz__next").click();
        }
        await page.goto("/?demo");

        await nav(page, a, "nav.settings").click();
        await expect(page.locator("[data-screen=settings]")).toBeVisible();
        await a.check("settings");
        await page.getByTestId("diagnostics-card").scrollIntoViewIfNeeded();
        await a.check("settings-diagnostics", { focus: false });

        await page.locator("[data-screen=settings]").getByRole("button", { name: a.t("sheet.testMic") }).first().click();
        await expect(page.locator("[data-screen=micCheck]")).toBeVisible();
        await page.waitForTimeout(800);
        await a.check("mic-check");
        await page.keyboard.press("Escape");
        await expect(page.locator("[data-screen=settings]")).toBeVisible();

        await nav(page, a, "nav.import").click();
        await expect(page.locator("[data-screen=import]")).toBeVisible();
        await a.check("import-suno");
        await page.getByRole("radio", { name: a.t("imp.audioFiles") }).or(page.getByRole("tab", { name: a.t("imp.audioFiles") })).first().click();
        await a.check("import-files");

        a.finish("setup");
      });

      test("song sheet, sing solo/duet/duel, pause, results", async ({ page }) => {
        test.setTimeout(240_000);
        const a = new Auditor(page, lang, vp);
        await seed(page, lang, null);
        await openLibrary(page, a);

        let sheet = await openSheet(page, "Two Lanterns");
        await a.check("song-sheet");
        // a toast over the open sheet, then over the library: it docks in the top bar, off the content
        await sheet.getByTestId("sheet-fav").click();
        await expect(page.locator(".k-toast")).toBeVisible();
        await a.check("toast-sheet", { focus: false });
        await page.keyboard.press("Escape");
        await expect(sheet).toBeHidden();
        await a.check("toast-library", { focus: false });
        await page.mouse.move(0, 0);
        await expect(page.locator(".k-toast")).toHaveCount(0, { timeout: 10_000 });
        sheet = await openSheet(page, "Two Lanterns");
        const modes = sheet.getByRole("radiogroup", { name: a.t("sheet.mode") }).getByRole("radio");
        await modes.filter({ hasText: a.t("common.duet") }).click();
        await a.check("song-sheet-duet");
        await sheet.getByRole("button", { name: a.t("sheet.sing"), exact: true }).click();
        await waitPhase(page, "playing");
        await page.waitForTimeout(2500);
        await a.check("sing-duet", { focus: false });
        await page.keyboard.press("Escape");
        await waitPhase(page, "paused");
        // the pause menu keeps a highlighted item (arrows / Tab move it) instead of DOM focus rings
        await a.check("pause-menu", { focus: false });
        await page.keyboard.press("Tab");
        await expect(page.locator(".kst-sel")).toHaveCount(1);
        await page.getByRole("menuitem", { name: a.t("pause.quit") }).click();
        await expect(page.locator("[data-screen=library]")).toBeVisible();

        sheet = await openSheet(page, "Neon Kettle");
        await sheet.getByRole("button", { name: a.t("sheet.sing"), exact: true }).click();
        await waitPhase(page, "playing");
        await page.waitForTimeout(2500);
        await a.check("sing-solo", { focus: false });
        await quitSing(page, a);

        sheet = await openSheet(page, "Rocket Sauce");
        const m2 = sheet.getByRole("radiogroup", { name: a.t("sheet.mode") }).getByRole("radio");
        await m2.filter({ hasText: a.t("sheet.modeDuel") }).click();
        await a.check("song-sheet-duel");
        await sheet.getByRole("button", { name: a.t("sheet.sing"), exact: true }).click();
        await waitPhase(page, "playing");
        await page.waitForTimeout(2500);
        await a.check("sing-duel", { focus: false });
        await quitSing(page, a);

        sheet = await openSheet(page, "Mała Chmurka");
        await sheet.getByRole("button", { name: a.t("sheet.sing"), exact: true }).click();
        await waitPhase(page, "playing");
        await page.waitForTimeout(1500);
        await fastForward(page, 1.5);
        const cont = page.getByRole("button", { name: new RegExp(a.t("res.continue")) });
        await expect(cont).toBeVisible({ timeout: 40_000 });
        await expect(cont).toHaveClass(/krs-ready/, { timeout: 15_000 });
        await page.waitForTimeout(1200);
        await a.check("results");

        a.finish("sing");
      });

      test("party: lobby modes, guests, next up, leaderboard, wheel", async ({ page }) => {
        test.setTimeout(180_000);
        const a = new Auditor(page, lang, vp);
        await seed(page, lang, { players: SINGERS, queue: [], history: HISTORY, mode: "classic", opts: OPTS, teamOf: {} });
        await openLibrary(page, a);
        await nav(page, a, "nav.party").click();
        const main = page.locator("main");
        await expect(main.getByRole("heading", { name: a.t("lobby.title") })).toBeVisible();
        await a.check("party-lobby");
        const cards = page.getByRole("radiogroup", { name: a.t("mode.tonightsGame") }).getByRole("radio");
        await expect(cards).toHaveCount(6);
        for (const [i, m] of ["classic", "passmic", "blind", "race", "wheel", "tournament"].entries()) {
          if (i > 0) await cards.nth(i).click();
          await page.mouse.move(0, 0);
          await main.locator(".party__modes, [role=radiogroup]").first().scrollIntoViewIfNeeded();
          await a.check(`party-mode-${m}`, { focus: false });
        }
        await cards.nth(4).click();
        await main.getByRole("button", { name: a.t("lobby.start") }).click();
        const wheel = page.getByRole("dialog", { name: a.t("wheel.title") });
        await expect(wheel).toBeVisible();
        await a.check("wheel");
        await wheel.getByRole("button", { name: a.t("wheel.spin") }).click();
        await expect(wheel.getByRole("button", { name: a.t("wheel.singIt") })).toBeEnabled({ timeout: 15_000 });
        await a.check("wheel-landed");
        await page.keyboard.press("Escape");
        await expect(wheel).toBeHidden();

        // back to classic, queue a song
        await cards.first().click();
        await main.getByRole("button", { name: a.t("nav.import") }).first().click();
        const picker = page.getByRole("dialog", { name: a.t("lobby.pickerTitle") });
        await expect(picker).toBeVisible();
        await a.check("party-picker");
        await picker.getByRole("button", { name: /Rocket Sauce/ }).click();
        await picker.getByRole("button", { name: a.t("common.done") }).click();
        await expect(picker).toBeHidden();

        await main.getByRole("button", { name: a.t("gp.letJoin") }).click();
        await expect(main.getByRole("img", { name: /QR/ })).toBeVisible();
        await main.getByTestId("guest-url").scrollIntoViewIfNeeded();
        await a.check("party-guests-qr");

        await main.getByRole("button", { name: a.t("lobby.leaderboard"), exact: true }).click();
        await expect(page.locator("[data-screen=leaderboard]")).toBeVisible();
        await a.check("leaderboard");
        await page.keyboard.press("Escape");
        await expect(main.getByRole("heading", { name: a.t("lobby.title") })).toBeVisible();

        await main.getByRole("button", { name: a.t("lobby.start") }).click();
        await expect(page.locator("[data-screen=nextUp]")).toBeVisible();
        await a.check("next-up");
        await page.getByRole("button", { name: a.t("next.lobby") }).click();

        a.finish("party");
      });

      test("tournament bracket at M and XL text", async ({ page }) => {
        test.setTimeout(90_000);
        const a = new Auditor(page, lang, vp);
        await seed(page, lang, tournamentNight());
        for (const scale of ["m", "xl"]) {
          await page.addInitScript((s) => localStorage.setItem("karaokey.uiScale", JSON.stringify(s)), scale);
          await openLibrary(page, a);
          await nav(page, a, "nav.party").click();
          await page.locator("main").getByRole("button", { name: a.t("party.tour.title"), exact: true }).click();
          await expect(page.getByTestId("tournament")).toBeVisible();
          await page.mouse.move(0, 0);
          // the bracket slides in column by column (slower to paint at 4K): audit the resting layout
          await page.waitForFunction(() =>
            document.getAnimations().every((an) => an.playState !== "running" || (an.effect as KeyframeEffect | null)?.getTiming().iterations === Infinity),
          );
          await a.check(scale === "m" ? "tournament-bracket" : "tournament-bracket-xl");
        }
        a.finish("tournament");
      });

      test("editor, shortcuts, review", async ({ page }) => {
        test.setTimeout(120_000);
        const a = new Auditor(page, lang, vp);
        await seed(page, lang, null);
        await openLibrary(page, a);
        const sheet = await openSheet(page, "Mała Chmurka");
        await sheet.getByRole("button", { name: a.t("sheet.editTiming") }).click();
        await expect(page.locator(".ke-song")).toHaveText("Mała Chmurka");
        await page.waitForTimeout(800);
        await a.check("editor", { focus: false }); // Tab = next note in the editor (see the shortcut sheet)
        await page.keyboard.press("?");
        await expect(page.getByRole("dialog", { name: a.t("ed.shortcuts") })).toBeVisible();
        await a.check("editor-shortcuts");
        await page.keyboard.press("Escape");
        await expect(page.getByRole("dialog")).toBeHidden();
        await page.keyboard.press("Shift+U");
        await page.waitForTimeout(500);
        await a.check("editor-review", { focus: false });

        a.finish("editor");
      });
    });
  }

test.describe("@qa keyboard-only audit", () => {
  test.use({ viewport: { width: 1920, height: 1080 } });
  const focusedText = (page: Page) => page.evaluate(() => (document.activeElement?.textContent ?? "").trim());

  test("Esc goes back everywhere, dialogs return focus, Tab never gets stuck", async ({ page }) => {
    test.setTimeout(120_000);
    const a = new Auditor(page, "en", { width: 1920, height: 1080 });
    await seed(page, "en", null);
    await openLibrary(page, a);

    // no trap: 40 Tabs keep moving focus
    const seen = new Set<string>();
    let prev = "";
    let stuck = 0;
    for (let i = 0; i < 40; i++) {
      await page.keyboard.press("Tab");
      const cur = await page.evaluate(() => {
        const el = document.activeElement as HTMLElement | null;
        return el ? `${el.tagName}|${el.getAttribute("aria-label") ?? ""}|${(el.textContent ?? "").trim().slice(0, 30)}|${Math.round(el.getBoundingClientRect().top)}` : "";
      });
      if (cur === prev) stuck++;
      seen.add(cur);
      prev = cur;
    }
    expect(stuck, "Tab stayed on the same element").toBeLessThan(2);
    expect(seen.size).toBeGreaterThan(5);

    // song sheet: open with Enter on a card, Esc closes it and focus returns to the card
    await card(page, "Neon Kettle").focus();
    await page.keyboard.press("Enter");
    const sheet = page.getByRole("dialog");
    await expect(sheet).toBeVisible();
    for (let i = 0; i < 25; i++) await page.keyboard.press("Tab");
    expect(await page.evaluate(() => !!document.activeElement?.closest("[role=dialog]")), "Tab stays inside the sheet").toBe(true);
    await page.keyboard.press("Escape");
    await expect(sheet).toBeHidden();
    await expect.poll(() => focusedText(page), { message: "focus returns to the card" }).toMatch(/Neon Kettle/);

    // Esc from every top-level screen goes back to the library
    for (const [key, screen] of [
      ["nav.settings", "settings"],
      ["nav.import", "import"],
      ["nav.party", "party"],
    ] as const) {
      await nav(page, a, key).click();
      await expect(page.locator(`[data-screen=${screen}]`)).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.locator("[data-screen=library]"), `Esc from ${screen}`).toBeVisible();
    }

    // editor: the shortcut sheet is a real dialog (Tab stays inside, Esc closes, focus comes back), Esc leaves the editor
    await openSheet(page, "Mała Chmurka");
    await page.getByRole("dialog").getByRole("button", { name: a.t("sheet.editTiming") }).click();
    await expect(page.locator(".ke-song")).toHaveText("Mała Chmurka");
    await page.keyboard.press("?");
    const help = page.getByRole("dialog", { name: a.t("ed.shortcuts") });
    await expect(help).toBeVisible();
    for (let i = 0; i < 5; i++) await page.keyboard.press("Tab");
    expect(await page.evaluate(() => !!document.activeElement?.closest("[role=dialog]")), "Tab stays inside the shortcut sheet").toBe(true);
    await page.keyboard.press("Escape");
    await expect(help).toBeHidden();
    await page.keyboard.press("Escape");
    await expect(page.locator(".ke-song")).toBeHidden();
    expect(a.warnings, "console warnings").toEqual([]);
  });
});
