import { test, expect, openApp, openSheet, hudScore, readNumber, waitPhase, songList, SHORT_SONG } from "./fixtures";

test.describe("sing (demo mic)", () => {
  test("quick sing: score rises, Esc pauses, Quit returns to the library", async ({ page }) => {
    await openApp(page);
    const sheet = await openSheet(page, "Neon Kettle");
    await sheet.getByRole("button", { name: "Sing", exact: true }).press("Enter");

    await waitPhase(page, /countdown|playing/);
    await expect(page.getByRole("button", { name: "Pause" })).toBeVisible();
    await expect.poll(() => readNumber(hudScore(page)), { timeout: 15_000, message: "demo singer scores points" }).toBeGreaterThan(0);

    await page.keyboard.press("Escape");
    await waitPhase(page, "paused");
    const menu = page.getByRole("menuitem");
    await expect(menu.first()).toHaveText("Resume");
    await expect(menu.last()).toHaveText("Quit");
    await expect(menu.filter({ hasText: "Restart" })).toHaveCount(1);
    // Esc again resumes, then pause once more and quit with the keyboard
    await page.keyboard.press("Escape");
    await waitPhase(page, "playing");
    await page.keyboard.press("Escape");
    await waitPhase(page, "paused");
    // selection starts on Resume; Up wraps to the last item, Quit
    await page.keyboard.press("ArrowUp");
    await expect(menu.last()).toHaveClass(/kst-sel/);
    await page.keyboard.press("Enter");

    await expect(songList(page)).toBeVisible();
    await expect(page.locator("[data-screen=library]")).toBeVisible();
  });

  test("full song to results on the shortest fixture", async ({ page }) => {
    test.setTimeout(90_000);
    await openApp(page);
    const sheet = await openSheet(page, SHORT_SONG);
    await sheet.getByRole("button", { name: "Sing", exact: true }).click();
    await waitPhase(page, "playing", 20_000);
    // sing for real for a while so there is a score, then jump close to the end
    await expect.poll(() => readNumber(hudScore(page)), { timeout: 15_000 }).toBeGreaterThan(0);

    const results = page.getByRole("button", { name: /Continue/ });
    await expect(results).toBeVisible({ timeout: 60_000 });
    await expect(page.locator(".krs-rating").first()).not.toHaveText(/^\s*$/);
    await expect.poll(() => readNumber(page.locator(".krs-total, .krs-score").first()), { timeout: 10_000 }).toBeGreaterThan(0);
    await expect(results).toHaveClass(/krs-ready/, { timeout: 15_000 });
    await page.waitForTimeout(1500);
    await page.screenshot({ path: "e2e/artifacts/results.png" });

    await results.press("Enter");
    await expect(songList(page)).toBeVisible();
  });
});
