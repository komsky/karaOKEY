/**
 * Library at scale + organisation: windowed grid with `?stress=500`, favourites, playlists, filter chips,
 * the "Continue" / "Most sung tonight" rows. Screenshots (EN + PL) go to /mnt/project-files/screens when
 * that folder exists (else e2e/artifacts).
 */
import { existsSync, mkdirSync } from "node:fs";
import { test, expect, openApp, songList, songCard, FIXTURES, type Page } from "./fixtures";

const SHOTS = existsSync("/mnt/project-files") ? "/mnt/project-files/screens" : "e2e/artifacts";
mkdirSync(SHOTS, { recursive: true });

const grid = (page: Page) => page.getByTestId("song-grid");
const chip = (page: Page, name: string | RegExp) => page.getByRole("group", { name: "Filters" }).getByRole("button", { name });
const lists = (page: Page) => page.getByRole("radiogroup", { name: "Playlists" });
const focusedIndex = (page: Page) =>
  page.evaluate(() => Number(document.activeElement?.closest<HTMLElement>(".vgrid__item")?.dataset.index ?? -1));

async function openStress(page: Page, n = 500, extra = "") {
  await page.goto(`/?demo&stress=${n}${extra}`);
  await expect(grid(page)).toHaveAttribute("data-count", String(n + FIXTURES.length), { timeout: 30_000 });
  await expect(songList(page).getByRole("button").first()).toBeFocused();
}

test.describe("library at scale (?stress=500)", () => {
  test("windowed grid: fast first render, smooth scroll, keyboard reaches the 200th song", async ({ page }) => {
    await openStress(page);
    const perf = await page.evaluate(() => (window as unknown as { __karaokeyPerf: Record<string, number> }).__karaokeyPerf);
    console.log(`[perf] listSongs ${perf.listSongsMs} ms for ${perf.songs} songs; grid render ${perf.gridRenderMs} ms, first paint ${perf.gridPaintMs} ms, ${perf.gridItems} cards in DOM`);
    expect(perf.songs).toBe(504);
    expect(perf.gridRenderMs).toBeLessThan(300);
    // only a window of cards is in the DOM
    const inDom = await page.locator(".vgrid__item").count();
    expect(inDom).toBeGreaterThan(6);
    expect(inDom).toBeLessThan(80);

    // let covers settle, then time 120 frames idle and 120 frames scrolling the page 60 px/frame
    await page.waitForTimeout(800);
    const measure = (scroll: boolean) =>
      page.evaluate(
        (scroll) =>
          new Promise<{ fps: number; p95: number; long: number; frames: number }>((resolve) => {
            const sc = document.querySelector<HTMLElement>(".app__main")!;
            sc.scrollTop = 0;
            const times: number[] = [];
            let last = 0;
            let n = 0;
            const step = (now: number) => {
              if (last) times.push(now - last);
              last = now;
              if (scroll) sc.scrollTop += 60;
              if (++n < 120) requestAnimationFrame(step);
              else {
                const d = times.slice(2).sort((a, b) => a - b);
                const avg = d.reduce((a, b) => a + b, 0) / d.length;
                resolve({ fps: Math.round(1000 / avg), p95: Math.round(d[Math.floor(d.length * 0.95)]!), long: d.filter((x) => x > 34).length, frames: d.length });
              }
            };
            requestAnimationFrame(() => requestAnimationFrame(step));
          }),
        scroll,
      );
    const idleFull = await measure(false);
    const scrollFull = await measure(true);
    // the animated full-screen stage backdrop alone halves the frame rate of software-rendered headless
    // Chromium (no GPU), with or without the library; isolate the grid from it for the 60 fps check
    const style = await page.addStyleTag({ content: ".stage-bg{display:none!important}" });
    const scroll = await measure(true);
    await style.evaluate((el) => el.remove());
    console.log(
      `[perf] scroll ${scroll.fps} fps avg (p95 frame ${scroll.p95} ms, ${scroll.long}/${scroll.frames} frames > 34 ms) without the backdrop; ` +
        `with the animated backdrop: idle ${idleFull.fps} fps, scrolling ${scrollFull.fps} fps`,
    );
    expect(scroll.fps).toBeGreaterThanOrEqual(50);
    // scrolling 500 songs costs about the same as standing still
    expect(scrollFull.fps).toBeGreaterThanOrEqual(Math.floor(idleFull.fps * 0.8));
    expect(await page.locator(".vgrid__item").count()).toBeLessThan(80);
    await page.screenshot({ path: `${SHOTS}/library2-stress-scrolled.png` });

    // back to the top card, then arrows down/right to index 199 (the 200th song)
    await page.evaluate(() => document.querySelector<HTMLElement>(".app__main")!.scrollTo(0, 0));
    await songList(page).getByRole("button").first().focus();
    await page.keyboard.press("ArrowRight");
    expect(await focusedIndex(page)).toBe(1);
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("ArrowDown");
    const cols = await focusedIndex(page);
    expect(cols).toBeGreaterThanOrEqual(3);
    let idx = cols;
    while (idx + cols <= 199) {
      await page.keyboard.press("ArrowDown");
      await expect.poll(() => focusedIndex(page)).toBe(idx + cols);
      idx += cols;
    }
    while (idx < 199) {
      await page.keyboard.press("ArrowRight");
      await expect.poll(() => focusedIndex(page)).toBe(idx + 1);
      idx++;
    }
    const label = (await page.evaluate(() => document.activeElement?.getAttribute("aria-label"))) ?? "";
    const title = label.split(" by ")[0]!;
    // the focused card is on screen and the spotlight follows it
    await expect(page.locator(".vgrid__item[data-index='199'] .song-card")).toBeInViewport();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(title);
    expect(await page.locator(".vgrid__item").count()).toBeLessThan(80);
    await page.keyboard.press("Enter");
    await expect(page.getByRole("dialog").getByRole("heading", { level: 2, name: title })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toBeHidden();
    // the modal hands focus back to the card on the next task
    await expect(page.locator(".vgrid__item[data-index='199'] .song-card")).toBeFocused();

    // End / Home jump across the window (and the window follows)
    await page.keyboard.press("End");
    await expect.poll(() => focusedIndex(page)).toBe(503);
    await expect(page.locator(".vgrid__item[data-index='503'] .song-card")).toBeInViewport();
    await page.keyboard.press("Home");
    await expect.poll(() => focusedIndex(page)).toBe(0);
    await page.keyboard.press("ArrowDown");
    await expect.poll(() => focusedIndex(page)).toBe(cols);
  });

  test("filters and sort work on 500 songs", async ({ page }) => {
    await openStress(page);
    await chip(page, /^Duets/).click();
    const duets = Number(await grid(page).getAttribute("data-count"));
    expect(duets).toBeGreaterThan(50);
    expect(duets).toBeLessThan(504);
    await chip(page, /^Polish/).click();
    const plDuets = Number(await grid(page).getAttribute("data-count"));
    expect(plDuets).toBeLessThan(duets);
    await expect(page.getByText(`${plDuets} of 504`)).toBeVisible();
    await page.getByRole("button", { name: "Clear filters" }).click();
    await expect(grid(page)).toHaveAttribute("data-count", "504");
    await page.getByRole("radiogroup", { name: "Sort" }).getByRole("radio", { name: "Title" }).click();
    const first = await songList(page).getByRole("button").first().getAttribute("aria-label");
    expect(first).toMatch(/^(Biała|Broken|Ciche|Ciepła|Crystal|Cicha)/);
  });
});

test.describe("library organisation", () => {
  test("favourites: F toggles, chip filters, persists, sheet button", async ({ page }) => {
    await openApp(page);
    const cards = songList(page).getByRole("button");
    await expect(cards.first()).toBeFocused();
    const firstTitle = (await cards.first().getAttribute("aria-label"))!.split(" by ")[0]!;
    await page.keyboard.press("f");
    await expect(page.getByText(`"${firstTitle}" added to favourites`)).toBeVisible();
    await expect(cards.first()).toHaveAttribute("aria-label", /, favourite$/);
    await expect(cards.first().getByTestId("card-fav")).toBeVisible();
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("F");
    await expect(chip(page, /^Favourites/)).toContainText("2");

    await chip(page, /^Favourites/).click();
    await expect(cards).toHaveCount(2);
    await expect(chip(page, /^Favourites/)).toHaveAttribute("aria-pressed", "true");

    // persisted (favourites + the active chip)
    await page.reload();
    await expect(cards).toHaveCount(2, { timeout: 20_000 });
    await expect(chip(page, /^Favourites/)).toHaveAttribute("aria-pressed", "true");

    // sheet: remove from favourites
    await songCard(page, firstTitle).click();
    const sheet = page.getByRole("dialog");
    await sheet.getByTestId("sheet-fav").click();
    await expect(sheet.getByTestId("sheet-fav")).toHaveAttribute("aria-pressed", "false");
    await page.keyboard.press("Escape");
    await expect(cards).toHaveCount(1);
  });

  test("filter chips: duets, languages, needs review, never sung", async ({ page }) => {
    await openApp(page);
    const cards = songList(page).getByRole("button");
    await chip(page, /^Duets/).click();
    await expect(cards).toHaveCount(1);
    await expect(songCard(page, "Two Lanterns")).toBeVisible();
    await chip(page, /^Duets/).click();
    await chip(page, /^Polish/).click();
    await expect(cards).toHaveCount(1);
    await expect(songCard(page, "Mała Chmurka")).toBeVisible();
    await chip(page, /^English/).click(); // languages OR together
    await expect(cards).toHaveCount(4);
    await chip(page, /^Polish/).click();
    await expect(cards).toHaveCount(3);
    await chip(page, /^English/).click();
    await chip(page, /^Never sung/).click();
    await expect(cards).toHaveCount(4);
    await chip(page, /^Never sung/).click();
    const review = Number((await chip(page, /^Needs review/).locator(".chip__n").textContent()) ?? "0");
    if (review > 0) {
      await chip(page, /^Needs review/).click();
      await expect(cards).toHaveCount(review);
    }
  });

  test("playlists: create from the sheet, order, rename, queue for the party, delete", async ({ page }) => {
    await openApp(page);
    const cards = songList(page).getByRole("button");

    // song 1 -> new playlist
    await songCard(page, "Rocket Sauce").click();
    let sheet = page.getByRole("dialog");
    await sheet.getByTestId("sheet-playlist").click();
    await page.getByRole("dialog").getByRole("button", { name: "New playlist" }).click();
    const name = page.getByRole("textbox", { name: "Playlist name" });
    await expect(name).toBeFocused();
    await name.fill("Road trip");
    await page.keyboard.press("Enter");
    await expect(page.getByText('Added to "Road trip"')).toBeVisible();
    await page.keyboard.press("Escape"); // sheet
    await expect(page.getByRole("dialog")).toBeHidden();

    // song 2 -> existing playlist via the picker
    await songCard(page, "Mała Chmurka").click();
    sheet = page.getByRole("dialog");
    await sheet.getByTestId("sheet-playlist").click();
    await page.getByRole("dialog").getByRole("button", { name: /Road trip/ }).click();
    await expect(page.getByRole("dialog").getByRole("button", { name: /Road trip/ })).toHaveAttribute("aria-pressed", "true");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toBeHidden();

    // open the playlist: songs in the order added
    await lists(page).getByRole("radio", { name: /Road trip/ }).click();
    await expect(page.getByTestId("playlist-head")).toContainText("Road trip");
    await expect(cards).toHaveCount(2);
    const order = () => cards.evaluateAll((els) => els.map((e) => e.getAttribute("aria-label")!.split(" by ")[0]));
    expect(await order()).toEqual(["Rocket Sauce", "Mała Chmurka"]);
    // Shift+Right moves the focused song later
    await cards.first().focus();
    await page.keyboard.press("Shift+ArrowRight");
    await expect.poll(order).toEqual(["Mała Chmurka", "Rocket Sauce"]);

    // rename
    await page.getByTestId("playlist-head").getByRole("button", { name: "Rename" }).click();
    await page.getByRole("textbox", { name: "Playlist name" }).fill("Sunday drive");
    await page.getByRole("dialog").getByRole("button", { name: "Save" }).click();
    await expect(page.getByTestId("playlist-head")).toContainText("Sunday drive");
    await page.screenshot({ path: `${SHOTS}/library2-playlist-en.png` });

    // persisted
    await page.reload();
    await expect(page.getByTestId("playlist-head")).toContainText("Sunday drive", { timeout: 20_000 });
    await expect.poll(order).toEqual(["Mała Chmurka", "Rocket Sauce"]);

    // queue the whole playlist for the party
    await page.getByRole("button", { name: "Party: queue this playlist" }).click();
    await expect(page.getByText('2 songs from "Sunday drive" queued')).toBeVisible();
    await expect(page.getByRole("navigation", { name: "Main" }).getByRole("button", { name: "Party", exact: true })).toHaveAttribute("aria-current", /page|true/);

    // delete
    await page.getByRole("navigation", { name: "Main" }).getByRole("button", { name: "Library", exact: true }).click();
    await page.getByTestId("playlist-head").getByRole("button", { name: "Delete" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Delete" }).click();
    await expect(page.getByTestId("playlist-head")).toBeHidden();
    await expect(lists(page).getByRole("radio", { name: /Sunday drive/ })).toHaveCount(0);
    await expect(cards).toHaveCount(4);
  });

  test("continue + most sung tonight rows are keyboard navigable", async ({ page }) => {
    await page.addInitScript(() => {
      if (sessionStorage.getItem("seeded")) return;
      sessionStorage.setItem("seeded", "1");
      const now = Date.now();
      const ids = ["Fixture Crew - Rocket Sauce", "Fixture Duo - Two Lanterns", "Fixture Band - Neon Kettle"];
      const h: Record<string, unknown> = {};
      ids.forEach((id, i) => (h[id] = { plays: 3 - i, lastAt: now - (i + 1) * 600_000, recent: Array.from({ length: 3 - i }, (_, k) => now - (i + 1) * 600_000 - k * 1000) }));
      localStorage.setItem("karaokey.library.history", JSON.stringify(h));
    });
    await openApp(page);
    const cont = page.getByTestId("row-continue");
    await expect(cont.getByRole("button")).toHaveCount(3);
    await expect(cont.getByRole("button").first()).toHaveAttribute("aria-label", /^Rocket Sauce by /);
    const tonight = page.getByTestId("row-tonight");
    await expect(tonight.getByRole("button").first()).toContainText("3× tonight");
    // never sung chip now excludes them
    await expect(chip(page, /^Never sung/)).toContainText("1");

    // from the first grid card, Up reaches the rows; Left/Right walk along a row
    await expect(songList(page).getByRole("button").first()).toBeFocused();
    await page.keyboard.press("ArrowUp");
    await expect(tonight.getByRole("button").first()).toBeFocused();
    await page.keyboard.press("ArrowRight");
    await expect(tonight.getByRole("button").nth(1)).toBeFocused();
    await page.keyboard.press("ArrowUp");
    await expect(cont.getByRole("button").nth(1)).toBeFocused();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Two Lanterns");
    await page.keyboard.press("f");
    await expect(page.getByText('"Two Lanterns" added to favourites')).toBeVisible();
    await page.screenshot({ path: `${SHOTS}/library2-rows-en.png` });
    await page.keyboard.press("Enter");
    await expect(page.getByRole("dialog").getByRole("heading", { level: 2, name: "Two Lanterns" })).toBeVisible();
  });

  test("screenshots EN + PL (stress library, chips, generated covers)", async ({ page }) => {
    await page.addInitScript(() => {
      const now = Date.now();
      localStorage.setItem(
        "karaokey.library.history",
        JSON.stringify({ "stress-0007": { plays: 2, lastAt: now - 60_000, recent: [now - 60_000, now - 90_000] }, "stress-0012": { plays: 1, lastAt: now - 3_600_000, recent: [now - 3_600_000] } }),
      );
      localStorage.setItem("karaokey.library.favourites", JSON.stringify(["stress-0002", "stress-0005"]));
      localStorage.setItem("karaokey.library.playlists", JSON.stringify([{ id: "p1", name: "Friday hits", songIds: ["stress-0002", "stress-0009"], createdAt: 1 }]));
    });
    await openStress(page);
    await page.waitForTimeout(1200); // covers
    await page.screenshot({ path: `${SHOTS}/library2-en.png` });
    await chip(page, /^Favourites/).click();
    await page.waitForTimeout(500);
    await page.screenshot({ path: `${SHOTS}/library2-favourites-en.png` });
    await chip(page, /^Favourites/).click();

    await page.evaluate(() => {
      localStorage.setItem("karaokey.uiLang", "pl");
      localStorage.setItem("karaokey.language", JSON.stringify("pl"));
    });
    await page.reload();
    await expect(grid(page)).toHaveAttribute("data-count", "504", { timeout: 30_000 });
    await expect(page.getByRole("group", { name: "Filtry" })).toBeVisible();
    await expect(page.getByText("Najczęściej śpiewane dziś wieczorem")).toBeVisible();
    await page.waitForTimeout(1200);
    await page.screenshot({ path: `${SHOTS}/library2-pl.png` });
    await page.getByRole("radiogroup", { name: "Playlisty" }).getByRole("radio", { name: /Friday hits/ }).click();
    await expect(page.getByRole("button", { name: "Impreza: dodaj playlistę do kolejki" })).toBeVisible();
    await page.screenshot({ path: `${SHOTS}/library2-playlist-pl.png` });
  });
});
