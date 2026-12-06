import { test, expect, openApp, mainNav, type Page } from "./fixtures";

/**
 * Update notifications in web mode with a mocked platform answer (platform/updates-web.ts reads
 * window.__KARAOKEY_UPDATE_MOCK__): the top-bar pill after the 5 s background check, the dialog with
 * release notes, download progress -> Install now, quiet during the party flow, Settings › About, and the
 * one-time What's new after an update.
 */
const NOTES = "## 0.1.9\n\n- Shiny update notifications\n- Faster library\n\n<!-- app-notes-end -->\n\n---\n\nAutomated Windows build of claude/x";
const INFO = {
  version: "0.1.9",
  notes: NOTES,
  setupUrl: "https://github.com/komsky/karaOKEY/releases/download/nightly/KaraOKEY_0.1.9_x64-setup.exe",
  sizeBytes: 41_234_567,
  publishedAt: "2026-12-06T18:20:11Z",
};

async function mockUpdate(page: Page, mock: Record<string, unknown>, lastRun = "0.1.8") {
  await page.addInitScript(
    ([m, last]) => {
      (window as unknown as { __KARAOKEY_UPDATE_MOCK__: unknown }).__KARAOKEY_UPDATE_MOCK__ = m;
      if (localStorage.getItem("karaokey.updates.lastRunVersion") === null) localStorage.setItem("karaokey.updates.lastRunVersion", JSON.stringify(last));
    },
    [mock, lastRun] as const,
  );
}
const pill = (page: Page) => page.getByTestId("update-pill");

test.describe("updates", () => {
  test("pill -> dialog with notes -> download -> install now", async ({ page }) => {
    await mockUpdate(page, { currentVersion: "0.1.8", info: INFO, downloadMs: 500 });
    await openApp(page);
    // background check runs 5 s after start, never at startup
    await expect(pill(page)).toHaveCount(0);
    await expect(pill(page)).toBeVisible({ timeout: 15_000 });
    await expect(pill(page)).toHaveText("Update 0.1.9 available");
    // it lives in the top bar
    await expect(page.locator(".topbar .update-pill")).toBeVisible();

    await pill(page).click();
    const dialog = page.getByRole("dialog", { name: "KaraOKEY 0.1.9 is ready" });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText("You have 0.1.8");
    await expect(dialog).toContainText("39.3 MB");
    await expect(dialog.getByRole("listitem")).toHaveText(["Shiny update notifications", "Faster library"]);
    await expect(dialog).not.toContainText("Automated Windows build");

    await dialog.getByRole("button", { name: "Download & install" }).click();
    await expect(dialog.getByRole("progressbar")).toBeVisible();
    const install = dialog.getByRole("button", { name: "Install now" });
    await expect(install).toBeVisible();
    await expect(dialog).toContainText("KaraOKEY closes and the installer opens");
    await install.click();
    await expect.poll(() => page.evaluate(() => window.__KARAOKEY_UPDATE_INSTALLED__)).toBe("Downloads/KaraOKEY_0.1.9_x64-setup.exe");
  });

  test("Later hides the pill; quiet during the party flow", async ({ page }) => {
    await mockUpdate(page, { currentVersion: "0.1.8", info: INFO });
    await openApp(page);
    await expect(pill(page)).toBeVisible({ timeout: 15_000 });

    await mainNav(page, "Party").click();
    await expect(pill(page)).toHaveCount(0);
    await mainNav(page, "Library").click();
    await expect(pill(page)).toBeVisible();

    await pill(page).click();
    await page.getByRole("dialog").getByRole("button", { name: "Later" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(pill(page)).toHaveCount(0);
  });

  test("Settings › About: version, check now, auto-check toggle, offline", async ({ page }) => {
    await mockUpdate(page, { currentVersion: "0.1.8", info: INFO });
    await openApp(page);
    await mainNav(page, "Settings").click();
    const card = page.getByTestId("about-card");
    await expect(card).toContainText("Version 0.1.8");
    await card.getByRole("button", { name: "Check for updates" }).click();
    await expect(card).toContainText("Version 0.1.9 is available.");
    await card.getByRole("button", { name: "See update" }).click();
    await expect(page.getByRole("dialog", { name: "KaraOKEY 0.1.9 is ready" })).toBeVisible();
    await page.keyboard.press("Escape");

    const toggle = card.getByRole("switch", { name: /Check for updates automatically/ });
    await expect(toggle).toHaveAttribute("aria-checked", "true");
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(await page.evaluate(() => localStorage.getItem("karaokey.updates.autoCheck"))).toBe("false");

    await page.evaluate(() => (window.__KARAOKEY_UPDATE_MOCK__ = { currentVersion: "0.1.8", info: "offline" }));
    await card.getByRole("button", { name: "Check for updates" }).click();
    await expect(card).toContainText("Could not check for updates");
  });

  test("What's new shows once after an update", async ({ page }) => {
    await mockUpdate(page, { currentVersion: "0.1.8" }, "0.1.6");
    await openApp(page);
    const dialog = page.getByRole("dialog", { name: "What's new" });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText("Updated to 0.1.8");
    await expect(dialog).toContainText("since 0.1.6");
    await expect(dialog.getByRole("heading", { name: "0.1.8" })).toBeVisible();
    await expect(dialog.getByRole("heading", { name: "0.1.7" })).toBeVisible();
    await expect(dialog.getByRole("heading", { name: "0.1.6" })).toHaveCount(0);
    await page.screenshot({ path: "e2e/artifacts/whats-new.png" });
    await dialog.getByRole("button", { name: "Let's sing" }).click();
    await expect(dialog).toHaveCount(0);
    expect(await page.evaluate(() => localStorage.getItem("karaokey.updates.lastRunVersion"))).toBe('"0.1.8"');

    await page.reload();
    await expect(page.getByRole("list", { name: "Songs" }).getByRole("button").first()).toBeVisible();
    await page.waitForTimeout(800);
    await expect(page.getByRole("dialog", { name: "What's new" })).toHaveCount(0);
  });
});
