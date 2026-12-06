import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { chromium } from "playwright";
import { join } from "node:path";
import { test, expect, openApp, openSheet, mainNav, hudScore, readNumber, waitPhase, SHORT_SONG } from "./fixtures";

/**
 * Phone as a mic, web mode: the mic page (/mic.html, a 390x844 "phone" tab) detects pitch from Chromium's fake
 * capture device (a synthesised melody wav, looping) and streams frame batches to the host tab over the
 * BroadcastChannel mock of the desktop WSS relay. The host syncs clocks, picks "Phone: Anna" as Player 1's mic
 * and sings the short fixture without `?demo`: the score must rise from the phone's frames alone.
 */

const WAV = join("e2e", "artifacts", "phone-mic-melody.wav");
const SCREENS = process.env.PHONE_MIC_SCREENS_DIR ?? "/mnt/project-files/screens";

/**
 * A looping melody over the fixture's pitches (D4 F4 A4 C5, 140 ms each, with harmonics like a voice), so
 * every chart note is matched (octave-folded, easy tolerance) for part of its length whatever the start offset.
 */
function synthMelody(seconds = 12): Buffer {
  const sr = 48000;
  const steps = [62, 65, 69, 72];
  const stepLen = Math.round(0.14 * sr);
  const n = seconds * sr;
  const pcm = new Int16Array(n);
  let ph = 0;
  for (let i = 0; i < n; i++) {
    const k = Math.floor(i / stepLen);
    const hz = 440 * 2 ** ((steps[k % steps.length] - 69) / 12);
    const j = i % stepLen;
    const env = Math.min(1, j / 240, (stepLen - j) / 240);
    ph += (2 * Math.PI * hz) / sr;
    pcm[i] = Math.round(9000 * env * (Math.sin(ph) + 0.35 * Math.sin(2 * ph) + 0.15 * Math.sin(3 * ph)));
  }
  const head = Buffer.alloc(44);
  head.write("RIFF", 0);
  head.writeUInt32LE(36 + n * 2, 4);
  head.write("WAVE", 8);
  head.write("fmt ", 12);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(sr, 24);
  head.writeUInt32LE(sr * 2, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write("data", 36);
  head.writeUInt32LE(n * 2, 40);
  return Buffer.concat([head, Buffer.from(pcm.buffer)]);
}

mkdirSync(join("e2e", "artifacts"), { recursive: true });
writeFileSync(WAV, synthMelody());

/** same browser pick as playwright.config.ts (its launchOptions are replaced to add the capture file) */
function chromiumPath(): string | undefined {
  if (process.env.E2E_CHROMIUM) return process.env.E2E_CHROMIUM;
  try {
    if (existsSync(chromium.executablePath())) return undefined;
  } catch {
    /* fall through */
  }
  const root = process.env.PLAYWRIGHT_BROWSERS_PATH ?? "/opt/pw-browsers";
  if (!existsSync(root)) return undefined;
  for (const d of readdirSync(root).filter((x) => /^chromium-\d+$/.test(x)).sort().reverse()) {
    for (const sub of ["chrome-linux64/chrome", "chrome-linux/chrome"]) {
      const p = join(root, d, sub);
      if (existsSync(p)) return p;
    }
  }
  return undefined;
}

test.use({
  launchOptions: {
    executablePath: chromiumPath(),
    args: [
      "--autoplay-policy=no-user-gesture-required",
      "--use-fake-ui-for-media-stream",
      "--use-fake-device-for-media-stream",
      `--use-file-for-fake-audio-capture=${join(process.cwd(), WAV)}`,
    ],
  },
});

type PhoneHook = {
  list(): { phoneId: string; name: string; online: boolean; synced: boolean }[];
  stats(id: string): { frames: number; batches: number; offsetMs: number; rttMs: number; syncSamples: number } | undefined;
};
const hostPhones = (page: import("@playwright/test").Page) =>
  page.evaluate(() => {
    const h = (window as unknown as { __karaokeyPhoneMics?: PhoneHook }).__karaokeyPhoneMics;
    if (!h) return null;
    return h.list().map((p) => ({ ...p, ...h.stats(p.phoneId)! }));
  });

test("a phone joins as a mic, syncs clocks, and its frames score on the sing screen", async ({ page }) => {
  test.setTimeout(120_000);
  mkdirSync(SCREENS, { recursive: true });
  await openApp(page, { demo: false });

  // TV: guest access shows a second QR for the mic page
  await mainNav(page, "Party").click();
  const main = page.locator("main");
  await main.getByRole("button", { name: "Let guests join" }).click();
  const mics = main.getByRole("group", { name: "Phone mics" });
  await expect(mics.getByRole("img", { name: /Phone mic page code/ })).toBeVisible();
  const micUrl = (await mics.getByTestId("mic-url").textContent())!.trim();
  expect(micUrl).toMatch(/\/mic\.html$/);

  // the phone
  const phone = await page.context().newPage();
  await phone.setViewportSize({ width: 390, height: 844 });
  await phone.goto(micUrl);
  await phone.getByLabel("Your name").fill("Anna");
  await phone.getByRole("button", { name: "Join as singer Anna" }).click();
  await expect(phone.getByRole("list", { name: "Player slots" })).toBeVisible();
  await phone.getByRole("button", { name: "New singer Anna" }).click();
  await expect(phone.getByLabel("Current note")).not.toHaveText("–", { timeout: 10_000 }); // hears the melody

  // host: Anna is a party singer with the phone as her mic; clocks are synced; frames flow
  await expect(mics.getByRole("list", { name: "Phone mics connected" })).toContainText("Anna");
  await expect(main.getByRole("button", { name: /^Anna, \w+\. Edit$/ })).toBeVisible();
  await expect.poll(async () => (await hostPhones(page))?.[0]?.syncSamples ?? 0, { timeout: 10_000 }).toBeGreaterThanOrEqual(3);
  await expect.poll(async () => (await hostPhones(page))?.[0]?.frames ?? 0, { timeout: 10_000 }).toBeGreaterThan(40);
  const st = (await hostPhones(page))![0];
  expect(st.online && st.synced).toBe(true);
  // two tabs of one browser: different time origins, same wall clock -> the offset is their origin gap (< 1 min)
  expect(Math.abs(st.offsetMs)).toBeLessThan(60_000);
  expect(st.rttMs).toBeLessThan(200);
  await phone.screenshot({ path: join(SCREENS, "phone-mic-phone.png") });
  await page.screenshot({ path: join(SCREENS, "phone-mic-lobby.png") });

  // sing the short fixture with "Phone: Anna" as Player 1's mic (no demo singer)
  await mainNav(page, "Library").click();
  const sheet = await openSheet(page, SHORT_SONG);
  await sheet.getByRole("button", { name: /^Player 1 mic:/ }).click();
  await page.getByRole("listbox", { name: "Player 1 mic" }).getByRole("option", { name: "Phone: Anna" }).click();
  await expect(sheet.getByRole("button", { name: "Player 1 mic: Phone: Anna" })).toBeVisible();
  await sheet.getByRole("button", { name: "Sing", exact: true }).click();
  await waitPhase(page, "playing", 20_000);
  const before = (await hostPhones(page))![0].frames;
  await expect.poll(async () => readNumber(hudScore(page, 0)), { timeout: 30_000, message: "phone frames score" }).toBeGreaterThan(0);
  const s1 = await readNumber(hudScore(page, 0));
  await page.waitForTimeout(3000);
  const s2 = await readNumber(hudScore(page, 0));
  expect(s2, "score keeps rising while the phone sings").toBeGreaterThan(s1);
  expect((await hostPhones(page))![0].frames).toBeGreaterThan(before + 100);
  await page.screenshot({ path: join(SCREENS, "phone-mic-sing.png") });
  await phone.close();
});
