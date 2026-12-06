import { test, expect, openApp, songList, songSheet, waitPhase, hudScore, readNumber, type Page } from "./fixtures";

/**
 * Controller navigation with a fake standard-mapping gamepad: navigator.getGamepads() is replaced
 * before the app loads, and `gamepadconnected` is fired by hand. Everything after openApp() is
 * driven by pad buttons only — no keyboard, no mouse.
 */

const BTN = { A: 0, B: 1, X: 2, Y: 3, LB: 4, RB: 5, LT: 6, RT: 7, BACK: 8, START: 9, UP: 12, DOWN: 13, LEFT: 14, RIGHT: 15 } as const;

async function installFakePad(page: Page) {
  await page.addInitScript(() => {
    const pad = {
      id: "Fake Controller (STANDARD GAMEPAD Vendor: 045e Product: 02ea)",
      index: 0,
      connected: false,
      mapping: "standard",
      timestamp: 0,
      axes: [0, 0, 0, 0],
      buttons: Array.from({ length: 17 }, () => ({ pressed: false, touched: false, value: 0 })),
    };
    (window as unknown as { __pad: typeof pad }).__pad = pad;
    Object.defineProperty(navigator, "getGamepads", { configurable: true, value: () => (pad.connected ? [pad, null, null, null] : [null, null, null, null]) });
  });
}

async function connect(page: Page) {
  await page.evaluate(() => {
    const pad = (window as unknown as { __pad: { connected: boolean } }).__pad;
    pad.connected = true;
    window.dispatchEvent(Object.assign(new Event("gamepadconnected"), { gamepad: pad }));
  });
}

/** Hold a button for a few animation frames (so the app's rAF poll surely sees it), then release it. */
async function press(page: Page, button: number) {
  await page.evaluate(async (i) => {
    const pad = (window as unknown as { __pad: { buttons: { pressed: boolean; value: number }[]; timestamp: number } }).__pad;
    const frames = (n: number) => new Promise<void>((r) => {
      const step = () => (--n <= 0 ? r() : requestAnimationFrame(step));
      requestAnimationFrame(step);
    });
    pad.buttons[i] = { ...pad.buttons[i], pressed: true, value: 1 };
    pad.timestamp = performance.now();
    await frames(3);
    pad.buttons[i] = { ...pad.buttons[i], pressed: false, value: 0 };
    pad.timestamp = performance.now();
    await frames(3);
  }, button);
}

const focused = (page: Page) => page.evaluate(() => document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.textContent?.trim() ?? "");

test.describe("gamepad", () => {
  test("library → sheet → sing (demo) → pause → quit with pad buttons only", async ({ page }) => {
    await installFakePad(page);
    await openApp(page);
    await connect(page);
    await expect(page.getByText("Controller connected")).toBeVisible();
    const hints = page.getByTestId("controller-hints");
    await expect(hints).toHaveClass(/is-on/);
    await expect(hints).toContainText("Select");

    // D-pad moves focus between song cards (the first press may just land focus in the grid)
    await press(page, BTN.RIGHT);
    const before = await focused(page);
    expect(before).toMatch(/ by /);
    await press(page, BTN.RIGHT);
    await expect.poll(() => focused(page)).not.toBe(before);
    await press(page, BTN.LEFT);
    await expect.poll(() => focused(page)).toBe(before);

    // A opens the sheet, B closes it, A opens it again
    await press(page, BTN.A);
    const sheet = songSheet(page);
    await expect(sheet).toBeVisible();
    await expect(hints).toContainText("Close");
    await press(page, BTN.B);
    await expect(sheet).toBeHidden();
    await expect.poll(() => focused(page)).toBe(before);
    await press(page, BTN.A);
    await expect(sheet).toBeVisible();
    await expect.poll(() => focused(page)).toMatch(/Sing/);

    // A on the focused "Sing" button starts the demo song
    await press(page, BTN.A);
    await waitPhase(page, /countdown|playing/);
    await expect.poll(() => readNumber(hudScore(page)), { timeout: 15_000 }).toBeGreaterThan(0);

    // Start pauses, B resumes, Start pauses again
    await press(page, BTN.START);
    await waitPhase(page, "paused");
    await expect(hints).toContainText("Resume");
    await press(page, BTN.B);
    await waitPhase(page, "playing");
    await press(page, BTN.START);
    await waitPhase(page, "paused");

    // D-pad up wraps the selection to Quit; A quits back to the library
    const menu = page.getByRole("menuitem");
    await press(page, BTN.UP);
    await expect(menu.last()).toHaveClass(/kst-sel/);
    await expect(menu.last()).toHaveText("Quit");
    await press(page, BTN.A);
    await expect(page.locator("[data-screen=library]")).toBeVisible();
    await expect(songList(page)).toBeVisible();
    await page.screenshot({ path: "e2e/artifacts/gamepad-library.png" });
  });

  test("shoulder buttons switch tabs, held stick repeats, keyboard hides the hints", async ({ page }) => {
    await installFakePad(page);
    await openApp(page);
    await connect(page);
    await press(page, BTN.RB);
    await expect(page.locator("[data-screen=party]")).toBeVisible();
    await press(page, BTN.RB);
    await expect(page.locator("[data-screen=import]")).toBeVisible();
    await press(page, BTN.LB);
    await press(page, BTN.LB);
    await expect(page.locator("[data-screen=library]")).toBeVisible();

    // focus a card, then hold the stick right: initial move + repeats (400 ms delay, 120 ms interval)
    await press(page, BTN.LEFT);
    await expect.poll(() => focused(page)).toMatch(/ by /);
    const moves = await page.evaluate(async () => {
      const pad = (window as unknown as { __pad: { axes: number[] } }).__pad;
      let n = 0;
      const on = () => n++;
      document.addEventListener("focusin", on);
      pad.axes[0] = 0.9;
      await new Promise((r) => setTimeout(r, 650));
      pad.axes[0] = 0;
      await new Promise((r) => setTimeout(r, 100));
      document.removeEventListener("focusin", on);
      return n;
    });
    // 4 fixtures in one row: 1 press + up to 2 repeats in 650 ms (focus stops at the row end)
    expect(moves).toBeGreaterThanOrEqual(2);

    const hints = page.getByTestId("controller-hints");
    await expect(hints).toHaveClass(/is-on/);
    await page.keyboard.press("Shift");
    await expect(hints).not.toHaveClass(/is-on/);
  });
});
