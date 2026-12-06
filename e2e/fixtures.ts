import { test as base, expect, type Locator, type Page } from "@playwright/test";

/** The four bundled fixture songs (fixtures/charts), by title. */
export const FIXTURES = ["Mała Chmurka", "Neon Kettle", "Rocket Sauce", "Two Lanterns"] as const;
/** Shortest fixture (0:27), used for full-song runs. */
export const SHORT_SONG = "Mała Chmurka";

/** Console noise that is not an app bug we want to fail on. */
const IGNORED_CONSOLE = [/favicon\.ico/];

type Options = {
  /** pre-seed settings so the first-run wizard is skipped (default true) */
  seedFirstRun: boolean;
  /** extra console error patterns this test tolerates */
  allowConsole: RegExp[];
};
type Fixtures = {
  consoleErrors: string[];
};

export const test = base.extend<Options & Fixtures>({
  seedFirstRun: [true, { option: true }],
  allowConsole: [[], { option: true }],
  consoleErrors: [
    async ({ page, seedFirstRun, allowConsole }, use, testInfo) => {
      if (seedFirstRun) {
        await page.addInitScript(() => {
          // platform/web.ts stores settings as localStorage["karaokey.<key>"] = JSON
          if (localStorage.getItem("karaokey.firstRunDone") === null) localStorage.setItem("karaokey.firstRunDone", "true");
        });
      }
      const errors: string[] = [];
      const ignored = [...IGNORED_CONSOLE, ...allowConsole];
      const keep = (s: string) => !ignored.some((r) => r.test(s));
      page.on("console", (m) => {
        if (m.type() !== "error") return;
        const s = `${m.text()} @ ${m.location().url}`;
        if (keep(s)) errors.push(s);
      });
      page.on("pageerror", (e) => {
        const s = `pageerror: ${e.message}`;
        if (keep(s)) errors.push(s);
      });
      await use(errors);
      if (testInfo.status === testInfo.expectedStatus) expect(errors, "console errors during the test").toEqual([]);
    },
    { auto: true },
  ],
});
export { expect };
export type { Page, Locator };

/** Open the app (demo mode: fake mic, bundled fixtures) and wait for the library grid. */
export async function openApp(page: Page, opts: { demo?: boolean } = {}) {
  await page.goto(opts.demo === false ? "/" : "/?demo");
  await expect(songList(page).getByRole("button")).toHaveCount(FIXTURES.length, { timeout: 20_000 });
}

export const songList = (page: Page) => page.getByRole("list", { name: "Songs" });
export const songCard = (page: Page, title: string) => songList(page).getByRole("button", { name: new RegExp(`^${title} by `) });
export const mainNav = (page: Page, name: string) => page.getByRole("navigation", { name: "Main" }).getByRole("button", { name, exact: true });
export const songSheet = (page: Page) => page.getByRole("dialog");

/** Library → song sheet for `title`. */
export async function openSheet(page: Page, title: string) {
  await songCard(page, title).click();
  const sheet = songSheet(page);
  await expect(sheet.getByRole("heading", { name: title, level: 2 })).toBeVisible();
  return sheet;
}

/** Sing screen HUD score for player i (no test id yet; HUD is plain DOM drawn by the stage engine). */
export const hudScore = (page: Page, i = 0): Locator => page.locator(".kst-card-score").nth(i);
export async function readNumber(l: Locator): Promise<number> {
  const t = (await l.textContent()) ?? "";
  return Number(t.replace(/[^\d]/g, "")) || 0;
}

/** Wait until the stage engine reports `phase` (exposed as data-phase on the stage root). */
export async function waitPhase(page: Page, phase: string | RegExp, timeout = 20_000) {
  await expect(page.locator(".kst-root")).toHaveAttribute("data-phase", phase, { timeout });
}

/**
 * Demo-only dev hook: jump the song clock to `secondsBeforeEnd` before the end of the audio.
 * The stage exposes `window.__kstEngine.devSeek(t)` in demo mode.
 */
export async function fastForward(page: Page, secondsBeforeEnd: number) {
  return page.evaluate((s) => {
    const eng = (window as unknown as { __kstEngine?: { devSeek(t: number): void; endTime?: number } }).__kstEngine;
    const audio = eng as unknown as { endTime: number } | undefined;
    if (!eng || typeof eng.devSeek !== "function" || !audio?.endTime) return false;
    eng.devSeek(Math.max(0, audio.endTime - s));
    return true;
  }, secondsBeforeEnd);
}

/** Elements whose box sticks out of the viewport horizontally (ignores hidden/zero-size, fixed decorative layers). */
export async function horizontalOverflow(page: Page) {
  return page.evaluate(() => {
    const vw = document.documentElement.clientWidth;
    const out: string[] = [];
    if (document.documentElement.scrollWidth > vw + 1) out.push(`document scrollWidth ${document.documentElement.scrollWidth} > ${vw}`);
    for (const el of Array.from(document.body.querySelectorAll<HTMLElement>("*"))) {
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) continue;
      if (r.right <= vw + 1 && r.left >= -1) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === "hidden" || cs.display === "none" || Number(cs.opacity) === 0) continue;
      if (el.closest('[aria-hidden="true"]')) continue;
      // something in an ancestor clips it: not visible overflow
      let clipped = false;
      for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
        const ps = getComputedStyle(p);
        if (ps.overflowX !== "visible" || ps.overflow === "hidden" || ps.contain.includes("paint")) {
          clipped = true;
          break;
        }
      }
      if (clipped) continue;
      const desc = `${el.tagName.toLowerCase()}${el.className && typeof el.className === "string" ? "." + el.className.trim().split(/\s+/).join(".") : ""}`;
      out.push(`${desc} [${Math.round(r.left)}..${Math.round(r.right)}] "${(el.textContent ?? "").trim().slice(0, 40)}"`);
    }
    // scroll containers that grew a horizontal scrollbar (content pushed sideways inside the page)
    for (const el of Array.from(document.body.querySelectorAll<HTMLElement>("*"))) {
      const cs = getComputedStyle(el);
      if (cs.overflowX !== "auto" && cs.overflowX !== "scroll") continue;
      if (el.scrollWidth <= el.clientWidth + 1 || el.clientWidth < 2) continue;
      if (el.closest("[data-hscroll]")) continue; // opt-out for intentional carousels
      out.push(`horizontal scroll in ${el.tagName.toLowerCase()}.${String(el.className).trim().split(/\s+/).join(".")} (${el.scrollWidth} > ${el.clientWidth})`);
    }
    return out;
  });
}

/** Screenshot the viewport into e2e/artifacts/screens/<name>.png and assert nothing overflows horizontally. */
export async function snap(page: Page, name: string) {
  await page.waitForTimeout(400); // let entrance animations settle
  await page.screenshot({ path: `e2e/artifacts/screens/${name}.png` });
  expect(await horizontalOverflow(page), `horizontal overflow on ${name}`).toEqual([]);
}
