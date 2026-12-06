import { test, expect, openApp, songList, type Page } from "./fixtures";

// these tests start without the seeded `firstRunDone` setting
test.use({ seedFirstRun: false });

/** Open the app asking for the first-run wizard (`?setup`); skip the test if this build has none. */
async function openWizard(page: Page) {
  await page.goto("/?demo&setup");
  const wizard = page.locator("[data-screen=setup]");
  const library = songList(page).getByRole("button").first();
  await expect(wizard.or(library).first()).toBeVisible({ timeout: 20_000 });
  test.skip(!(await wizard.isVisible()), "no first-run wizard in this build");
  return wizard;
}

const firstRunDone = (page: Page) => page.evaluate(() => localStorage.getItem("karaokey.firstRunDone"));

test.describe("first-run wizard", () => {
  test("automated browsers land on the library without ?setup", async ({ page }) => {
    await openApp(page);
    await expect(page.locator("[data-screen=library]")).toBeVisible();
  });

  test("can be skipped", async ({ page }) => {
    const wizard = await openWizard(page);
    await wizard.getByRole("button", { name: /Skip setup/i }).click();
    await expect(songList(page)).toBeVisible();
    expect(await firstRunDone(page)).toBe("true");
  });

  test("can be completed step by step", async ({ page }) => {
    test.setTimeout(90_000);
    const wizard = await openWizard(page);
    await expect(wizard.getByRole("heading", { level: 1 })).toBeVisible();
    const steps = await wizard.getByRole("list", { name: "Setup steps" }).getByRole("listitem").count();
    expect(steps).toBeGreaterThan(1);
    const primary = wizard.getByRole("button", { name: /^(Let.s go|Next|Next \(or skip\)|Start singing)$/ });
    for (let i = 0; i < steps + 2; i++) {
      if (!(await wizard.isVisible())) break;
      const label = (await primary.textContent())?.trim();
      await primary.click();
      if (label && /Start singing/i.test(label)) break;
    }
    await expect(songList(page)).toBeVisible();
    expect(await firstRunDone(page)).toBe("true");
    // not shown again on the next visit
    await page.goto("/?demo");
    await expect(page.locator("[data-screen=library]")).toBeVisible();
  });
});
