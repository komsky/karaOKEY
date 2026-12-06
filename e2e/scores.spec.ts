import { test, expect, openApp, openSheet, songCard, songList, hudScore, readNumber, waitPhase, fastForward, mainNav, SHORT_SONG, type Page } from "./fixtures";

/** Sing the open sheet's song (button = "Sing" or "Practice") to the results screen, quickly. */
async function singToResults(page: Page, button: "Sing" | "Practice") {
  const sheet = page.getByRole("dialog");
  await sheet.getByRole("button", { name: button, exact: true }).click();
  await waitPhase(page, "playing", 20_000);
  await expect.poll(() => readNumber(hudScore(page)), { timeout: 15_000, message: "demo singer scores points" }).toBeGreaterThan(0);
  await expect.poll(() => fastForward(page, 2)).toBe(true);
  const cont = page.getByRole("button", { name: /Continue/ });
  await expect(cont).toBeVisible({ timeout: 30_000 });
  await expect(cont).toHaveClass(/krs-ready/, { timeout: 15_000 });
  return cont;
}

async function setSinger(page: Page, name: string) {
  const input = page.getByRole("dialog").getByRole("textbox", { name: "Player 1 name" });
  await input.fill(name);
}

test.describe("high scores, singers, practice", () => {
  test("a run lands in the top 5, shows on the card and sheet, survives a reload", async ({ page }) => {
    test.setTimeout(90_000);
    await openApp(page);
    await openSheet(page, SHORT_SONG);
    await expect(page.getByTestId("sheet-highscores-empty")).toBeVisible();
    await setSinger(page, "Zoe");
    const cont = await singToResults(page, "Sing");

    await expect(page.getByTestId("results-new-highscore")).toHaveText("New high score!");
    await page.waitForTimeout(800);
    await page.screenshot({ path: "e2e/artifacts/screens/scores-results.png" });
    await cont.press("Enter");

    // back in the library: focus returns to the song just sung, which now wears a best-score badge
    const card = songCard(page, SHORT_SONG);
    await expect(card).toBeFocused();
    await expect(card.getByTestId("card-best-score")).toBeVisible();

    await page.reload();
    await expect(songList(page).getByRole("button")).toHaveCount(4, { timeout: 20_000 });
    await expect(songCard(page, SHORT_SONG).getByTestId("card-best-score")).toBeVisible();
    const sheet = await openSheet(page, SHORT_SONG);
    const rows = sheet.getByTestId("highscore-row");
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText("Zoe");
    await expect(rows.first()).toContainText("Easy");
    await expect(rows.first()).toContainText("Today");
    // Zoe is a quick pick now, on any song
    await page.keyboard.press("Escape");
    const other = await openSheet(page, "Rocket Sauce");
    await expect(other.getByTestId("sheet-singers").getByRole("button", { name: /Zoe/ })).toBeVisible();
    await other.getByTestId("sheet-singers").getByRole("button", { name: /Zoe/ }).click();
    await expect(other.getByRole("textbox", { name: "Player 1 name" })).toHaveValue("Zoe");
    await page.screenshot({ path: "e2e/artifacts/screens/scores-sheet.png" });

    // second run on the same song: ranked (new best or #2)
    await page.keyboard.press("Escape");
    await openSheet(page, SHORT_SONG);
    await setSinger(page, "Max");
    await singToResults(page, "Sing");
    await expect(page.getByTestId("results-highscore")).toBeVisible();
    await expect(page.getByTestId("results-highscore")).toContainText(/New high score!|2nd best on this song/);
  });

  test("practice runs are never saved", async ({ page }) => {
    test.setTimeout(90_000);
    await openApp(page);
    await openSheet(page, SHORT_SONG);
    await setSinger(page, "Pat");
    const cont = await singToResults(page, "Practice");
    await expect(page.locator(".krs-kicker")).toContainText(/practice/i);
    await expect(page.getByTestId("results-highscore")).toHaveCount(0);
    await cont.press("Enter");
    await expect(songCard(page, SHORT_SONG)).toBeFocused();
    await expect(songCard(page, SHORT_SONG).getByTestId("card-best-score")).toHaveCount(0);
    const sheet = await openSheet(page, SHORT_SONG);
    await expect(sheet.getByTestId("sheet-highscores-empty")).toBeVisible();
    await expect(sheet.getByTestId("sheet-singers")).toHaveCount(0);
    const stored = await page.evaluate(() => localStorage.getItem("karaokey.highScores"));
    expect(stored === null || !stored.includes("Pat")).toBe(true);
  });

  test("focus: quit returns to the sung card; Esc from a tab returns to the content", async ({ page }) => {
    await openApp(page);
    await openSheet(page, "Two Lanterns");
    await page.getByRole("dialog").getByRole("button", { name: "Sing", exact: true }).click();
    await waitPhase(page, /countdown|playing/);
    await page.keyboard.press("Escape");
    await waitPhase(page, "paused");
    await page.getByRole("menuitem", { name: "Quit" }).click();
    await expect(songCard(page, "Two Lanterns")).toBeFocused();

    for (const tab of ["Settings", "Add songs", "Party"]) {
      await mainNav(page, tab).click();
      await expect(page.locator("[data-screen]")).not.toHaveAttribute("data-screen", "library");
      await page.keyboard.press("Escape");
      await expect(page.locator("[data-screen=library]")).toBeVisible();
      await expect(songCard(page, "Two Lanterns"), `focus after Esc from ${tab}`).toBeFocused();
    }
  });

  test("durations come from the audio for songs without analysis", async ({ page }) => {
    await openApp(page);
    // Neon Kettle has no analysis.json; its audio is ~0:42 (the chart estimate said 0:47)
    await expect(songCard(page, "Neon Kettle").getByTestId("card-duration")).toHaveText(/^0:4[23]$/);
  });

  test("editor: the start shown after saving equals the start after reopening", async ({ page }) => {
    await openApp(page);
    const sheet = await openSheet(page, "Rocket Sauce");
    await sheet.getByRole("button", { name: "Edit timing" }).click();
    const start = page.getByTestId("editor-selection-start");
    await page.keyboard.press("ArrowRight");
    await expect(start).toBeVisible();
    const t0 = parseFloat((await start.textContent()) ?? "");
    await page.keyboard.press("Shift+ArrowRight");
    await page.keyboard.press("Shift+ArrowRight");
    await page.keyboard.press("Shift+ArrowRight");
    await page.keyboard.press("Control+s");
    await expect(page.getByRole("button", { name: /^Saved$/ })).toBeVisible();
    const shown = (await start.textContent())!.trim();
    expect(parseFloat(shown)).toBeCloseTo(t0 + 0.03, 3);
    await page.getByRole("button", { name: "Close", exact: true }).click();
    await page.reload();
    await expect(songList(page).getByRole("button")).toHaveCount(4, { timeout: 20_000 });
    await (await openSheet(page, "Rocket Sauce")).getByRole("button", { name: "Edit timing" }).click();
    await page.keyboard.press("ArrowRight");
    await expect(start).toHaveText(shown);
  });
});
