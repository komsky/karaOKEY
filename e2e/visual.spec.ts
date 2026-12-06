import { test, expect, openApp, openSheet, mainNav, snap, waitPhase, songList } from "./fixtures";

test.describe("visual smoke 1920x1080", () => {
  test("main screens render without horizontal overflow", async ({ page }) => {
    await openApp(page);
    await snap(page, "library");

    await openSheet(page, "Two Lanterns");
    await snap(page, "song-sheet");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toBeHidden();

    await mainNav(page, "Party").click();
    await expect(page.getByRole("heading", { name: "Tonight's stage" })).toBeVisible();
    await snap(page, "party-lobby-empty");
    // the song picker needs a singer first
    await page.locator("main").getByRole("button", { name: "Add songs" }).click();
    await expect(page.getByText("Add a singer first")).toBeVisible();
    await page.locator("main").getByRole("button", { name: "Add singer" }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await snap(page, "party-singer");
    await page.getByRole("dialog").getByRole("button", { name: "Done" }).click();
    await page.locator("main").getByRole("button", { name: "Add songs" }).click();
    await expect(page.getByRole("dialog", { name: "Add songs to the queue" })).toBeVisible();
    await snap(page, "party-picker");
    await page.getByRole("dialog").getByRole("button", { name: /Two Lanterns/ }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Done" }).click();
    await expect(page.getByRole("dialog")).toBeHidden();
    await snap(page, "party-lobby");

    await mainNav(page, "Add songs").click();
    await expect(page.locator("[data-screen=import]")).toBeVisible();
    await snap(page, "import");

    await mainNav(page, "Settings").click();
    await expect(page.locator("[data-screen=settings]")).toBeVisible();
    await snap(page, "settings");

    // editor
    await mainNav(page, "Library").click();
    await (await openSheet(page, "Neon Kettle")).getByRole("button", { name: "Edit timing" }).click();
    await expect(page.getByText("Timing editor")).toBeVisible();
    await snap(page, "editor");
    await page.getByRole("button", { name: "Close", exact: true }).click();
    await expect(songList(page)).toBeVisible();

    // sing screen (duet song, two lanes) + pause menu
    const sheet = await openSheet(page, "Two Lanterns");
    await sheet.getByRole("radio", { name: "Duet" }).click();
    await sheet.getByRole("button", { name: "Sing", exact: true }).click();
    await waitPhase(page, "playing", 20_000);
    await page.waitForTimeout(3000);
    await snap(page, "sing-duet");
    await page.keyboard.press("Escape");
    await waitPhase(page, "paused");
    await snap(page, "sing-paused");
    await page.getByRole("menuitem", { name: "Quit" }).click();
    await expect(songList(page)).toBeVisible();
  });
});
