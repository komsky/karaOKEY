import { test, expect, openApp, mainNav, waitPhase, fastForward, SHORT_SONG, type Page } from "./fixtures";

/**
 * Sing along on phones (web mode: the phone page talks to the host tab over a BroadcastChannel; the desktop
 * guest server relays the same messages over its WebSocket). The host sings a fixture in demo mode while a
 * 390x844 phone shows the same line, with the same syllable highlighted, and follows pause / resume.
 */

type Syl = [number, number, string, number];
type Line = [number, number, Syl[]];
interface PhoneSing {
  key: string | null;
  t: number;
  now: number | null;
  synced: boolean;
  playing: boolean;
  phase: string | null;
  lanes: { line: number; syl: number; text: string | null }[];
  lines: Line[][];
}

const hostTime = (page: Page) => page.evaluate(() => (window as unknown as { __kstEngine: { songTime(): number } }).__kstEngine.songTime());
const phoneSing = (phone: Page) => phone.evaluate(() => (window as unknown as { __karaokeySing(): PhoneSing }).__karaokeySing());

/** same rules as the SINGALONG block in public/guest.html (line held 0.2 s after its end; syllable = last started) */
function expected(lines: Line[], t: number) {
  let line = lines.length;
  for (let i = 0; i < lines.length; i++)
    if (lines[i][1] > t - 0.2) {
      line = i;
      break;
    }
  let syl = -1;
  for (const [k, s] of (lines[line]?.[2] ?? []).entries()) if (s[0] <= t) syl = k;
  return { line, syl };
}

/** The phone shows the line + syllable the host is at, within `tol` seconds (plus one display frame). */
async function expectInSync(page: Page, phone: Page, tol = 0.1) {
  const h1 = await hostTime(page);
  const ph = await phoneSing(phone);
  const h2 = await hostTime(page);
  expect(ph.synced, "phone clock synced").toBe(true);
  expect(ph.now, "phone position").not.toBeNull();
  // position: within tolerance of the host clock sampled around it
  expect(ph.now!).toBeGreaterThan(h1 - tol);
  expect(ph.now!).toBeLessThan(h2 + tol);
  // highlighted syllable: what the host shows at some instant of the tolerance window (the frame may be ~1 frame old)
  const lines = ph.lines[0];
  const ok = new Set<string>();
  for (let t = h1 - tol - 0.05; t <= h2 + tol; t += 0.005) {
    const e = expected(lines, t);
    ok.add(`${e.line}:${e.syl}`);
  }
  const got = `${ph.lanes[0].line}:${ph.lanes[0].syl}`;
  expect([...ok], `phone shows ${got} (${ph.lanes[0].text}) at host ${h1.toFixed(3)}..${h2.toFixed(3)}`).toContain(got);
  return { host: (h1 + h2) / 2, phone: ph };
}

test.describe("sing along on phones", () => {
  test("phone shows the host's current line in sync, follows pause, reconnects and ends", async ({ page }) => {
    test.setTimeout(120_000);
    await openApp(page);
    await mainNav(page, "Party").click();
    const main = page.locator("main");
    await main.getByRole("button", { name: "Let guests join" }).click();
    const panel = main.getByLabel("Guests", { exact: true });
    const lyricsToggle = panel.getByRole("switch", { name: /Lyrics on phones/ });
    await expect(lyricsToggle).toBeChecked(); // default on
    const url = (await panel.getByTestId("guest-url").textContent())!.trim();

    const phone = await page.context().newPage();
    await phone.setViewportSize({ width: 390, height: 844 });
    await phone.goto(url);
    await phone.getByLabel("Your name").fill("Zoe");
    await phone.getByRole("button", { name: "Join the party" }).click();
    await phone.getByRole("button", { name: `Add ${SHORT_SONG}` }).click();
    await expect(phone.getByRole("button", { name: `Queued: ${SHORT_SONG}` })).toBeVisible();

    await main.getByRole("button", { name: "Start the show" }).click();
    await page.getByRole("button", { name: "Let's sing" }).click();
    await waitPhase(page, "playing", 20_000);

    // the phone switches to the sing-along view on its own
    const sing = phone.getByRole("region", { name: "Sing along" });
    await expect(sing).toBeVisible();
    await expect(sing).toContainText(SHORT_SONG);
    await expect(sing.getByRole("list", { name: "On the mic" })).toContainText("Zoe");
    await expect(phone.getByRole("navigation", { name: "Reactions" })).toBeVisible();
    await expect.poll(async () => (await phoneSing(phone)).synced).toBe(true);

    // 3 samples while the song plays: same line, same highlighted syllable (within 100 ms)
    let highlighted = 0;
    for (const wait of [1200, 1800, 1500]) {
      await page.waitForTimeout(wait);
      const s = await expectInSync(page, phone);
      if (s.phone.lanes[0].syl >= 0) highlighted++;
    }
    expect(highlighted, "at least one sample mid-line").toBeGreaterThan(0);
    await expect(sing.getByTestId("sing-line").locator('[aria-current="true"]')).toHaveCount(1);

    // screenshots: portrait / landscape, EN / PL (the phone keeps singing along)
    await phone.screenshot({ path: "e2e/artifacts/screens/singalong-portrait-en.png" });
    await phone.setViewportSize({ width: 844, height: 390 });
    await expect(sing).toBeVisible();
    await expect(phone.getByRole("navigation", { name: "Reactions" })).toBeInViewport();
    await phone.screenshot({ path: "e2e/artifacts/screens/singalong-landscape-en.png" });
    await sing.getByRole("button", { name: /^Language/ }).click();
    const singPl = phone.getByRole("region", { name: "Śpiewaj razem" });
    await expect(singPl).toBeVisible();
    await expect(singPl.getByRole("button", { name: "Piosenki i kolejka" })).toBeVisible();
    await phone.screenshot({ path: "e2e/artifacts/screens/singalong-landscape-pl.png" });
    await phone.setViewportSize({ width: 390, height: 844 });
    await phone.screenshot({ path: "e2e/artifacts/screens/singalong-portrait-pl.png" });
    await singPl.getByRole("button", { name: /^Język/ }).click();
    await expectInSync(page, phone);

    // reactions still work from the sing-along view
    await phone.getByRole("button", { name: "On fire" }).click();
    await expect(page.getByTestId("guest-reactions").getByRole("img", { name: "Zoe: On fire" })).toBeVisible();

    // pause on the host: the phone stops at the same spot and says so
    await page.keyboard.press("Escape");
    await waitPhase(page, "paused");
    await expect.poll(async () => (await phoneSing(phone)).phase).toBe("paused");
    await expect(sing.getByRole("status")).toHaveText("Paused");
    const paused = await hostTime(page);
    const a = await phoneSing(phone);
    await phone.waitForTimeout(600);
    const b = await phoneSing(phone);
    expect(Math.abs(a.now! - paused)).toBeLessThan(0.05);
    expect(b.now).toBe(a.now);
    expect(Math.abs(b.t - paused)).toBeLessThan(0.05);

    // the phone reloads (flaky Wi-Fi): it comes back to the same line, still paused
    await phone.reload();
    await expect(sing).toBeVisible();
    await expect.poll(async () => (await phoneSing(phone)).phase).toBe("paused");
    await expect.poll(async () => Math.abs(((await phoneSing(phone)).t ?? -99) - paused)).toBeLessThan(0.05);
    const back = await phoneSing(phone);
    expect(back.lanes[0]).toEqual(a.lanes[0]);

    // minimise to the song list and back
    await sing.getByRole("button", { name: "Songs & queue" }).click();
    await expect(sing).toBeHidden();
    await expect(phone.getByRole("list", { name: "Songs" })).toBeVisible();
    await phone.getByRole("button", { name: "Sing along" }).click();
    await expect(sing).toBeVisible();

    // resume: in sync again
    await page.keyboard.press("Escape");
    await waitPhase(page, "playing");
    await expect.poll(async () => (await phoneSing(phone)).playing).toBe(true);
    await page.waitForTimeout(700);
    await expectInSync(page, phone);

    // song end: the results screen closes the stream, the phone goes back to the party view
    await fastForward(page, 1.5);
    await expect(sing).toBeHidden({ timeout: 20_000 });
    await expect(phone.getByRole("region", { name: "Party" })).toBeVisible();
  });

  test("host can turn lyrics on phones off", async ({ page }) => {
    await openApp(page);
    await mainNav(page, "Party").click();
    const main = page.locator("main");
    await main.getByRole("button", { name: "Let guests join" }).click();
    const panel = main.getByLabel("Guests", { exact: true });
    await panel.getByRole("switch", { name: /Lyrics on phones/ }).click();
    await expect(panel.getByRole("switch", { name: /Lyrics on phones/ })).not.toBeChecked();
    const url = (await panel.getByTestId("guest-url").textContent())!.trim();
    const phone = await page.context().newPage();
    await phone.setViewportSize({ width: 390, height: 844 });
    await phone.goto(url);
    await phone.getByLabel("Your name").fill("Ola");
    await phone.getByRole("button", { name: "Join the party" }).click();
    await phone.getByRole("button", { name: `Add ${SHORT_SONG}` }).click();
    await main.getByRole("button", { name: "Start the show" }).click();
    await page.getByRole("button", { name: "Let's sing" }).click();
    await waitPhase(page, "playing", 20_000);
    await expect(phone.getByLabel("Now singing")).toContainText(SHORT_SONG);
    await page.waitForTimeout(1000);
    await expect(phone.getByRole("region", { name: "Sing along" })).toBeHidden();
  });
});
