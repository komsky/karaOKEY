import { test, expect, openApp, openSheet, type Page } from "./fixtures";

/** Editor test hook (src/editor/EditorScreen.tsx: window.__keditor). */
type LineInfo = { start: number; end: number; notes: { start: number; duration: number; pitch: number; confidence?: number }[] };
const lineInfo = (page: Page, i: number) => page.evaluate((i) => (window as any).__keditor.line(i) as LineInfo, i);
const handle = (page: Page, i: number, part: "start" | "end" | "body") =>
  page.evaluate(([i, part]) => (window as any).__keditor.lineHandle(i, part) as { x: number; y: number }, [i, part] as const);

async function openEditor(page: Page, title: string) {
  const sheet = await openSheet(page, title);
  await sheet.getByRole("button", { name: "Edit timing" }).click();
  await expect(page.locator(".ke-song")).toHaveText(title);
  await expect.poll(() => page.evaluate(() => !!(window as any).__keditor?.lineHandle(0, "start"))).toBe(true);
}

async function drag(page: Page, from: { x: number; y: number }, dx: number, shift = false) {
  if (shift) await page.keyboard.down("Shift");
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  for (let k = 1; k <= 8; k++) await page.mouse.move(from.x + (dx * k) / 8, from.y);
  await page.mouse.up();
  if (shift) await page.keyboard.up("Shift");
}

test.describe("editor: line handles + review", () => {
  test("drag a line handle moves the whole line, Shift-drag stretches it, undo restores", async ({ page }) => {
    await openApp(page);
    await openEditor(page, "Rocket Sauce");
    await page.keyboard.press("o"); // onset snap off: exact pixel deltas
    const before = await lineInfo(page, 0);

    await drag(page, await handle(page, 0, "start"), 90);
    const moved = await lineInfo(page, 0);
    const dt = moved.start - before.start;
    expect(dt).toBeGreaterThan(0.2);
    moved.notes.forEach((n, i) => {
      expect(n.start - before.notes[i].start).toBeCloseTo(dt, 6);
      expect(n.duration).toBeCloseTo(before.notes[i].duration, 6);
    });
    await expect(page.getByRole("button", { name: /^Save$/ })).toBeEnabled();

    await page.keyboard.press("Control+z");
    await expect.poll(async () => (await lineInfo(page, 0)).start).toBeCloseTo(before.start, 6);

    // Shift-drag the end grip: start stays, the line (and every note) gets longer proportionally
    await drag(page, await handle(page, 0, "end"), 80, true);
    const st = await lineInfo(page, 0);
    expect(st.start).toBeCloseTo(before.start, 6);
    const k = (st.end - st.start) / (before.end - before.start);
    expect(k).toBeGreaterThan(1.1);
    st.notes.forEach((n, i) => expect(n.duration).toBeCloseTo(before.notes[i].duration * k, 3));

    await page.keyboard.press("Control+z");
    await expect.poll(async () => (await lineInfo(page, 0)).end).toBeCloseTo(before.end, 6);
  });

  test("review uncertain steps through low-confidence notes with a progress counter", async ({ page }) => {
    await openApp(page);
    await openEditor(page, "Mała Chmurka");
    const chip = page.getByRole("button", { name: /\d+ uncertain/ });
    await expect(chip).toBeVisible();
    const total = Number(/(\d+)/.exec((await chip.textContent()) ?? "")![1]);
    expect(total).toBeGreaterThan(1);

    await page.getByRole("button", { name: "▶ Review" }).click();
    const banner = page.getByTestId("editor-review");
    await expect(banner).toBeVisible();
    await expect(banner).toContainText(`0 of ${total} reviewed`);
    await expect(page.locator(".ke-insp")).toContainText(/Confidence\s*\d+%/);

    // Enter accepts and moves on
    await page.keyboard.press("Enter");
    await expect(banner).toContainText(`1 of ${total} reviewed`);

    // arrows adjust the note under review (pitch up a semitone), counted as reviewed
    const pitchBefore = await page.locator(".ke-insp").textContent();
    await page.keyboard.press("ArrowUp");
    await expect(page.locator(".ke-insp")).not.toHaveText(pitchBefore ?? "");
    await expect(banner).toContainText(`2 of ${total} reviewed`);
    await page.keyboard.press("Control+z");
    await expect(banner).toContainText(`1 of ${total} reviewed`);

    // Esc leaves review mode
    await page.keyboard.press("Escape");
    await expect(banner).toBeHidden();
    await expect(chip).toHaveText(`${total - 1} uncertain`);
  });
});
