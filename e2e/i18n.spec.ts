import { mkdirSync } from "node:fs";
import { test, expect, openApp, mainNav, horizontalOverflow, waitPhase, type Page } from "./fixtures";

/**
 * Polish UI: switch the language in Settings, walk the main screens in Polish (screenshots at 1920x1080 with an
 * overflow check, since Polish strings run longer), check it survives a reload, and that the phone pages pick
 * their own language with an EN/PL toggle.
 */
const SCREENS = process.env.I18N_SCREENS_DIR ?? "e2e/artifacts/screens";

async function shot(page: Page, name: string) {
  mkdirSync(SCREENS, { recursive: true });
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${SCREENS}/${name}.png` });
  expect(await horizontalOverflow(page), `horizontal overflow on ${name}`).toEqual([]);
}
const plNav = (page: Page, name: string) => page.getByRole("navigation", { name: "Menu główne" }).getByRole("button", { name, exact: true });

test.describe("Polish UI", () => {
  test("switch to Polski in Settings, main screens are translated", async ({ page }) => {
    test.setTimeout(90_000);
    await openApp(page);
    // English by default in automated browsers (navigator.language en-US)
    await expect(mainNav(page, "Library")).toBeVisible();

    await mainNav(page, "Settings").click();
    await page.getByRole("radiogroup", { name: "Language" }).getByRole("radio", { name: "Polski" }).click();
    await expect(page.locator("html")).toHaveAttribute("lang", "pl");
    await expect(page.getByRole("heading", { name: "Próba mikrofonu", level: 1 })).toBeVisible();
    await expect(plNav(page, "Ustawienia")).toHaveAttribute("aria-current", "page");
    await expect(page.getByRole("radiogroup", { name: "Język" }).getByRole("radio", { name: "Polski" })).toHaveAttribute("aria-checked", "true");
    await shot(page, "pl-settings");

    // library
    await plNav(page, "Biblioteka").click();
    const list = page.getByRole("list", { name: "Piosenki" });
    await expect(list.getByRole("button")).toHaveCount(4);
    await expect(page.getByPlaceholder("Szukaj piosenek lub wykonawców")).toBeVisible();
    await expect(page.getByRole("button", { name: "Import z Suno" })).toBeVisible();
    await expect(page.locator(".spotlight .eyebrow")).toContainText(/4 piosenki · gotowe do śpiewania: \d/);
    await shot(page, "pl-library");

    // song sheet -> sing (demo mic) -> pause menu
    await list.getByRole("button", { name: /^Two Lanterns – / }).click();
    const sheet = page.getByRole("dialog");
    await expect(sheet.getByRole("radio", { name: "Solo" })).toBeVisible();
    await expect(sheet.getByRole("button", { name: "Dodaj do kolejki" })).toBeVisible();
    await shot(page, "pl-song-sheet");
    await sheet.getByRole("button", { name: "Śpiewaj", exact: true }).click();
    await waitPhase(page, "playing", 25_000);
    await expect(page.locator(".kst-meter-label")).toHaveText("PUBLICZNOŚĆ");
    await page.waitForTimeout(2500);
    await shot(page, "pl-sing");
    await page.keyboard.press("Escape");
    await waitPhase(page, "paused");
    const menu = page.getByRole("menu");
    await expect(menu.getByRole("menuitem", { name: "Wznów" })).toBeVisible();
    await expect(menu.getByRole("menuitem", { name: "Ćwicz tę linijkę" })).toBeVisible();
    await shot(page, "pl-sing-paused");
    await menu.getByRole("menuitem", { name: "Wyjdź" }).click();

    // party lobby with a singer and a queued song
    await plNav(page, "Impreza").click();
    await expect(page.getByRole("heading", { name: "Dzisiejsza scena" })).toBeVisible();
    await page.locator("main").getByRole("button", { name: "Dodaj śpiewaka" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Gotowe" }).click();
    await page.locator("main").getByRole("button", { name: "Dodaj piosenki" }).click();
    const picker = page.getByRole("dialog", { name: "Dodaj piosenki do kolejki" });
    await picker.getByRole("button", { name: /Rocket Sauce/ }).click();
    await picker.getByRole("button", { name: "Gotowe" }).click();
    await expect(page.getByRole("button", { name: "Zaczynamy show" })).toBeEnabled();
    await expect(page.getByRole("radio", { name: /^Koło fortuny/ })).toBeVisible();
    await shot(page, "pl-party-lobby");
    await page.getByRole("button", { name: "Zaczynamy show" }).click();
    await expect(page.getByText("Następny na scenie")).toBeVisible();
    await shot(page, "pl-next-up");
    await page.getByRole("button", { name: "Poczekalnia" }).click();

    // import screen
    await plNav(page, "Dodaj piosenki").click();
    await expect(page.getByRole("heading", { name: "Wrzuć dziś, zaśpiewaj dziś" })).toBeVisible();
    await shot(page, "pl-import");

    // survives a reload (no English flash: the language is mirrored for the first paint)
    await page.reload();
    await expect(plNav(page, "Biblioteka")).toBeVisible();

    // and back to English
    await plNav(page, "Ustawienia").click();
    await page.getByRole("radiogroup", { name: "Język" }).getByRole("radio", { name: "English" }).click();
    await expect(page.getByRole("heading", { name: "Sound check", level: 1 })).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
  });

  test("setup wizard has the language picker on step 1", async ({ page }) => {
    await page.goto("/?demo&setup");
    const wizard = page.locator(".wiz");
    await expect(wizard.getByRole("heading", { level: 1 })).toContainText("Welcome to");
    await wizard.getByRole("radio", { name: "Polski" }).click();
    await expect(wizard.getByRole("heading", { level: 1 })).toContainText("Witaj w");
    await expect(wizard.getByRole("button", { name: "Zaczynamy" })).toBeVisible();
    await expect(wizard.getByRole("list", { name: "Kroki konfiguracji" })).toBeVisible();
    await shot(page, "pl-wizard");
  });
});

test.describe("phone pages", () => {
  test("guest page follows the phone language and toggles EN/PL", async ({ browser }) => {
    const ctx = await browser.newContext({ locale: "pl-PL", viewport: { width: 390, height: 844 } });
    const phone = await ctx.newPage();
    await phone.goto("/guest.html");
    await expect(phone.getByRole("button", { name: "Dołącz do imprezy" })).toBeVisible();
    await expect(phone.getByLabel("Twoje imię")).toHaveAttribute("placeholder", "np. Ada");
    await phone.getByRole("button", { name: /^Język/ }).click();
    await expect(phone.getByRole("button", { name: "Join the party" })).toBeVisible();
    await expect(phone.locator("html")).toHaveAttribute("lang", "en");
    // the choice sticks
    await phone.reload();
    await expect(phone.getByRole("button", { name: "Join the party" })).toBeVisible();
    await ctx.close();
  });

  test("mic page follows the phone language and toggles EN/PL", async ({ browser }) => {
    const ctx = await browser.newContext({ locale: "pl-PL", viewport: { width: 390, height: 844 } });
    const phone = await ctx.newPage();
    await phone.goto("/mic.html");
    await expect(phone.getByRole("heading", { level: 1 })).toHaveText("Twój telefon to mikrofon");
    await phone.getByLabel("Twoje imię").fill("Ania");
    await expect(phone.getByRole("button", { name: "Dołącz jako Ania" })).toBeVisible();
    await phone.getByRole("button", { name: /^Język/ }).click();
    await expect(phone.getByRole("button", { name: "Join as singer Ania" })).toBeVisible();
    await ctx.close();
  });
});
