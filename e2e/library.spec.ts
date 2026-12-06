import { test, expect, openApp, songList, songCard, FIXTURES } from "./fixtures";

test.describe("library", () => {
  test("shows the fixture songs, search filters, arrows move focus", async ({ page }) => {
    await openApp(page);
    for (const t of FIXTURES) await expect(songCard(page, t)).toBeVisible();

    // first card gets focus on load (remote-friendly)
    const cards = songList(page).getByRole("button");
    await expect(cards.first()).toBeFocused();

    // arrows: right moves to the next card, left comes back
    await page.keyboard.press("ArrowRight");
    await expect(cards.nth(1)).toBeFocused();
    await page.keyboard.press("ArrowRight");
    await expect(cards.nth(2)).toBeFocused();
    await page.keyboard.press("ArrowLeft");
    await expect(cards.nth(1)).toBeFocused();
    // the spotlight follows focus
    const focusedTitle = (await cards.nth(1).getAttribute("aria-label"))!.split(" by ")[0];
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(focusedTitle);

    // search filters by title and by artist, Esc clears
    const search = page.getByRole("searchbox", { name: "Search songs" });
    await search.fill("rocket");
    await expect(cards).toHaveCount(1);
    await expect(songCard(page, "Rocket Sauce")).toBeVisible();
    await search.fill("Fixture Duo");
    await expect(cards).toHaveCount(1);
    await expect(songCard(page, "Two Lanterns")).toBeVisible();
    await search.fill("zzz-nothing");
    await expect(cards).toHaveCount(0);
    await expect(page.getByText('No songs match "zzz-nothing"')).toBeVisible();
    await search.press("Escape");
    await expect(search).toHaveValue("");
    await expect(cards).toHaveCount(FIXTURES.length);

    // sort by title puts them alphabetically
    await page.getByRole("radiogroup", { name: "Sort" }).getByRole("radio", { name: "Title" }).click();
    const labels = await cards.evaluateAll((els) => els.map((e) => e.getAttribute("aria-label")!.split(" by ")[0]));
    expect(labels).toEqual([...labels].sort((a, b) => a.localeCompare(b)));
  });

  test("Enter opens the song sheet and Esc closes it", async ({ page }) => {
    await openApp(page);
    const cards = songList(page).getByRole("button");
    await expect(cards.first()).toBeFocused();
    await page.keyboard.press("Enter");
    const sheet = page.getByRole("dialog");
    await expect(sheet).toBeVisible();
    await expect(sheet.getByRole("button", { name: "Sing", exact: true })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(sheet).toBeHidden();
  });
});
