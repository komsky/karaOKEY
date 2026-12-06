import { test, expect, openApp, mainNav, waitPhase, readNumber, hudScore, SHORT_SONG } from "./fixtures";

test.describe("party", () => {
  test("@slow two singers, two songs: next up → sing → results → leaderboard", async ({ page }) => {
    test.setTimeout(120_000);
    await openApp(page);
    await mainNav(page, "Party").click();
    const main = page.locator("main");
    await expect(main.getByRole("heading", { name: "Tonight's stage" })).toBeVisible();
    await expect(main.getByRole("button", { name: "Start the show" })).toBeDisabled();

    // two singers
    for (const name of ["Ada", "Bob"]) {
      await main.getByRole("button", { name: "Add singer" }).click();
      const dlg = page.getByRole("dialog");
      await expect(dlg).toBeVisible();
      await dlg.getByRole("textbox", { name: "Name" }).fill(name);
      await dlg.getByRole("button", { name: "Done" }).click();
      await expect(dlg).toBeHidden();
      await expect(main.getByRole("button", { name: new RegExp(`^${name}, \\w+\\. Edit$`) })).toBeVisible();
    }

    // two songs, shortest first
    await main.getByRole("button", { name: "Add songs" }).click();
    const picker = page.getByRole("dialog", { name: "Add songs to the queue" });
    await expect(picker).toBeVisible();
    await picker.getByRole("button", { name: new RegExp(SHORT_SONG) }).click();
    await picker.getByRole("button", { name: /Rocket Sauce/ }).click();
    await picker.getByRole("button", { name: "Done" }).click();
    await expect(picker).toBeHidden();
    await expect(page.getByRole("banner").getByRole("button", { name: /2 singers · 2 queued/ })).toBeVisible();

    // show time
    await main.getByRole("button", { name: "Start the show" }).click();
    await expect(page.getByText("Next up", { exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { level: 1, name: SHORT_SONG })).toBeVisible();
    await page.getByRole("button", { name: "Let's sing" }).click();

    await waitPhase(page, "playing", 20_000);
    await expect.poll(() => readNumber(hudScore(page)), { timeout: 15_000 }).toBeGreaterThan(0);

    const cont = page.getByRole("button", { name: /Continue/ });
    await expect(cont).toBeVisible({ timeout: 60_000 });
    await cont.click();

    // leaderboard after the first song, offering the next one
    await expect(page.getByRole("heading", { level: 1, name: "How the night is going" })).toBeVisible();
    await expect(page.getByText(/Just sung:/)).toContainText(SHORT_SONG);
    await expect.poll(() => readNumber(page.locator(".podium__pts").first())).toBeGreaterThan(0);
    const next = page.getByRole("button", { name: "Next: Rocket Sauce" });
    await expect(next).toBeVisible();
    await next.click();
    await expect(page.getByRole("heading", { level: 1, name: "Rocket Sauce" })).toBeVisible();
    await page.getByRole("button", { name: "Lobby" }).click();
    await expect(page.getByRole("heading", { name: "Tonight's stage" })).toBeVisible();
    // the lobby queue now holds only the second song
    await expect(page.getByRole("banner").getByRole("button", { name: /2 singers · 1 queued/ })).toBeVisible();
  });
});
