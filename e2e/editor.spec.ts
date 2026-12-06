import { test, expect, openApp, openSheet, songList, type Page } from "./fixtures";

const SONG = "Rocket Sauce";

/** "Start" field of the editor's selection inspector, in seconds. */
async function selectedStart(page: Page): Promise<number> {
  const txt = (await page.locator(".ke-insp").textContent()) ?? "";
  const m = /Start\s*(-?\d+\.\d{3})\s*s/.exec(txt);
  return m ? Number(m[1]) : NaN;
}

async function openEditor(page: Page) {
  const sheet = await openSheet(page, SONG);
  await sheet.getByRole("button", { name: "Edit timing" }).click();
  await expect(page.getByText("Timing editor")).toBeVisible();
  await expect(page.locator(".ke-song")).toHaveText(SONG);
}

test.describe("editor", () => {
  test("select, nudge, undo, save and reopen", async ({ page }) => {
    await openApp(page);
    await openEditor(page);
    const save = page.getByRole("button", { name: /^Save(d)?$/ });
    await expect(save).toHaveText("Saved");
    await expect(save).toBeDisabled();

    // Right arrow selects the next note
    await page.keyboard.press("ArrowRight");
    await expect.poll(() => selectedStart(page)).not.toBeNaN();
    const t0 = await selectedStart(page);

    // Shift+Right nudges by +10 ms
    await page.keyboard.press("Shift+ArrowRight");
    await expect.poll(() => selectedStart(page)).toBeCloseTo(t0 + 0.01, 3);
    await expect(save).toHaveText("Save");

    // Ctrl+Z undoes it
    await page.keyboard.press("Control+z");
    await expect.poll(() => selectedStart(page)).toBeCloseTo(t0, 3);

    // nudge twice, save with Ctrl+S
    await page.keyboard.press("Shift+ArrowRight");
    await page.keyboard.press("Shift+ArrowRight");
    await expect.poll(() => selectedStart(page)).toBeCloseTo(t0 + 0.02, 3);
    await page.keyboard.press("Control+s");
    await expect(save).toHaveText("Saved");

    // close and reopen: the change persisted (web mode: IndexedDB)
    await page.getByRole("button", { name: "Close", exact: true }).click();
    await expect(songList(page)).toBeVisible();
    await openEditor(page);
    await page.keyboard.press("ArrowRight");
    await expect.poll(() => selectedStart(page)).toBeCloseTo(t0 + 0.02, 3);

    // and it survives a full reload
    await page.getByRole("button", { name: "Close", exact: true }).click();
    await page.reload();
    await expect(songList(page).getByRole("button")).toHaveCount(4, { timeout: 20_000 });
    await openEditor(page);
    await page.keyboard.press("ArrowRight");
    // saved charts keep ~8 ms resolution (editor/model.ts ensureBeatResolution), so allow a few ms
    await expect.poll(() => selectedStart(page)).toBeCloseTo(t0 + 0.02, 2);
  });

  test("closing with unsaved changes asks to save", async ({ page }) => {
    await openApp(page);
    await openEditor(page);
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("Shift+ArrowRight");
    await page.getByRole("button", { name: "Close", exact: true }).click();
    await expect(page.getByText("Save your timing fixes before leaving the editor?")).toBeVisible();
  });
});
