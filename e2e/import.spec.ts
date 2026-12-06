import { test, expect, openApp, mainNav, type Page } from "./fixtures";
import type { WebSunoMock } from "../src/platform/suno-web";

test.describe("import (web mode)", () => {
  test("explains AI import needs the desktop app and validates Suno links", async ({ page }) => {
    // never talk to suno.com from tests
    await page.route(/suno\.(com|ai)/, (r) => r.fulfill({ status: 404, body: "" }));
    await openApp(page);
    await page.getByRole("button", { name: "Import from Suno" }).click();
    const main = page.locator("main");
    await expect(main).toContainText(/needs the desktop app/i);

    const box = main.getByRole("textbox", { name: /Suno link/i });
    await expect(box).toBeVisible();
    const importBtn = main.getByRole("button", { name: /^Import( \d+ songs| song)?$/ });
    await expect(importBtn).toBeDisabled();
    const hint = main.getByText(/\d+ songs? found/);

    await box.fill("https://suno.com/song/97a4391c-46fe-4b38-84c8-1cddb65a362e");
    await expect(hint).toHaveText(/^\s*1 song found/);
    await expect(main).not.toContainText(/don't look like Suno links/);

    await box.fill(
      ["https://suno.com/song/97a4391c-46fe-4b38-84c8-1cddb65a362e", "https://example.com/not-suno", "https://suno.com/song/1a2b3c4d-1111-2222-3333-444455556666"].join("\n"),
    );
    await expect(hint).toHaveText(/^\s*2 songs found/);
    await expect(main).toContainText(/1 line\(?s?\)? (don't|doesn't|does not|do not) look like (a )?Suno link/i);
    // the browser build cannot run the analyzer, so importing stays disabled
    await expect(importBtn).toBeDisabled();
  });

  test("Add songs tab offers the UltraStar folder route", async ({ page }) => {
    await openApp(page);
    await mainNav(page, "Add songs").click();
    await expect(page.locator("main")).toContainText(/UltraStar/);
    await expect(page.getByRole("button", { name: /Add UltraStar folder/i })).toBeVisible();
  });
});

/* ------------------------------------------------------------------ bulk import with a mocked Suno + analyzer */

const sid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const PLAYLIST = "11111111-2222-4333-8444-555555555555";
const NAMES = ["", "Alpha", "Bravo", "Charlie", "Delta", "Echo", "Foxtrot"];
const clip = (n: number) => ({ url: `https://suno.com/song/${sid(n)}`, id: sid(n), title: NAMES[n], artist: "Synthetic Singer", durationSec: 120 + n, hasLyrics: true, coverUrl: null });

const MOCK: WebSunoMock = {
  delayMs: 100,
  importMs: 700,
  failIds: [sid(5)],
  clips: { [sid(1)]: clip(1), [sid(2)]: clip(2) },
  collections: {
    [PLAYLIST]: { kind: "playlist", id: PLAYLIST, title: "Party Mix", artist: "Synthetic Host", clips: [clip(2), clip(3), clip(4), clip(5)], total: 4 },
    host: { kind: "profile", id: "host", title: "Synthetic Host", clips: [clip(6)], total: 1 },
  },
};

async function mockSuno(page: Page) {
  await page.addInitScript((mock) => {
    window.__KARAOKEY_SUNO_MOCK__ = mock;
    localStorage.setItem("karaokey.sunoToken", JSON.stringify("synthetic-token"));
  }, MOCK);
  // never talk to suno.com from tests
  await page.route(/suno\.(com|ai)/, (r) => r.fulfill({ status: 404, body: "" }));
}

test.describe("bulk Suno import (mocked)", () => {
  test("songs + playlist + profile links -> pick -> queue with cancel, retry and skip-existing", async ({ page }) => {
    await mockSuno(page);
    await openApp(page);
    await mainNav(page, "Add songs").click();
    const main = page.locator("main");
    const box = main.getByRole("textbox", { name: /Suno link/i });
    await box.fill(
      [
        `https://suno.com/song/${sid(1)} https://suno.com/song/${sid(2)}`,
        `https://suno.com/playlist/${PLAYLIST}`,
        "https://suno.com/@host",
        "not-a-link",
      ].join("\n"),
    );

    // playlist + profile resolved, songs merged without duplicates (Bravo is in both)
    const lists = main.getByRole("list", { name: "Playlists and profiles" });
    await expect(lists.getByRole("listitem")).toHaveCount(2);
    await expect(lists).toContainText("Party Mix");
    await expect(lists).toContainText("4 songs");
    const rows = main.getByRole("list", { name: "Songs to import" }).getByRole("listitem");
    await expect(rows).toHaveCount(6);
    await expect(main.getByText(/6 songs found/)).toBeVisible();
    await expect(main).toContainText("1 line doesn't look like a Suno link");
    await expect(rows.nth(2)).toContainText("from Party Mix");

    // pick: uncheck Delta with the keyboard (focus + Enter), like a remote / gamepad would
    const delta = main.getByRole("checkbox", { name: "Import Delta" });
    await expect(delta).toHaveAttribute("aria-checked", "true");
    await delta.focus();
    await page.keyboard.press("Enter");
    await expect(delta).toHaveAttribute("aria-checked", "false");
    await expect(main).toContainText("5 of 6 selected");
    await main.getByRole("button", { name: "Select none" }).click();
    await expect(main).toContainText("0 of 6 selected");
    await main.getByRole("button", { name: "Select all" }).click();
    await delta.click();
    await expect(main).toContainText("5 of 6 selected");
    await main.locator(".import__form").screenshot({ path: "e2e/artifacts/import-bulk-pick.png" });

    await main.getByRole("button", { name: "Import 5 songs" }).click();
    const queue = main.getByRole("list", { name: "Import queue" }).getByRole("listitem");
    await expect(queue).toHaveCount(5);
    // cancel the last one while it is still waiting
    await main.getByRole("button", { name: "Cancel Foxtrot" }).click();
    await expect(queue.nth(4)).toContainText("Cancelled");
    // the text box keeps nothing (all selected songs were queued, Delta was unchecked)
    await expect(box).toHaveValue("");

    // the queue keeps running while we are elsewhere
    await mainNav(page, "Library").click();
    await expect(page.getByRole("list", { name: "Songs" })).toBeVisible();
    await page.waitForTimeout(800);
    await mainNav(page, "Add songs").click();
    await expect(queue).toHaveCount(5);
    await expect(main).toContainText("3 of 5 done", { timeout: 15_000 });
    await expect(main).toContainText("1 failed");
    await expect(queue.nth(3)).toContainText("Can't reach Suno");
    await main.locator(".jobs").screenshot({ path: "e2e/artifacts/import-bulk-queue.png" });

    // retry failed + cancelled: the network is back
    await page.evaluate(() => {
      window.__KARAOKEY_SUNO_MOCK__!.failIds = [];
    });
    await main.getByRole("button", { name: "Retry 2 failed" }).click();
    await expect(main).toContainText("5 of 5 done", { timeout: 15_000 });
    expect(await page.evaluate(() => window.__KARAOKEY_SUNO_IMPORTS__)).toEqual(
      [1, 2, 3, 5, 5, 6].map((n) => `https://suno.com/song/${sid(n)}`),
    );

    // the same playlist again: imported songs are marked and skipped, only Delta is new
    await box.fill(`https://suno.com/playlist/${PLAYLIST}`);
    await expect(rows).toHaveCount(4);
    await expect(rows.filter({ hasText: "In library" })).toHaveCount(3);
    await expect(main).toContainText("1 of 4 selected");
    await expect(main.getByRole("checkbox", { name: "Import Bravo" })).toBeDisabled();
    await expect(main.getByRole("switch", { name: /Skip songs already in the library/ })).toContainText("3 songs are already there");
    await main.getByRole("button", { name: "Import song", exact: true }).click();
    await expect(queue).toHaveCount(6);
    await expect(main).toContainText("6 of 6 done", { timeout: 10_000 });
    await main.getByRole("button", { name: "Clear finished" }).click();
    await expect(main.getByRole("list", { name: "Import queue" })).toHaveCount(0);
  });

  test("a playlist that Suno can't find shows the error and imports nothing", async ({ page }) => {
    await mockSuno(page);
    await openApp(page);
    await mainNav(page, "Add songs").click();
    const main = page.locator("main");
    await main.getByRole("textbox", { name: /Suno link/i }).fill("https://suno.com/playlist/99999999-2222-4333-8444-555555555555");
    const lists = main.getByRole("list", { name: "Playlists and profiles" });
    await expect(lists).toContainText("Suno has no playlist at this link");
    await expect(main.getByText(/0 songs found/)).toBeVisible();
    await expect(main.getByRole("button", { name: /^Import( \d+ songs| song)?$/ })).toBeDisabled();
  });
});

