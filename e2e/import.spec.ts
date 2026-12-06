import { test, expect, openApp, mainNav } from "./fixtures";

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
