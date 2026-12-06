import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { chromium } from "playwright";
import { join } from "node:path";
import { test, expect, openApp, openSheet, songList, SHORT_SONG, mainNav } from "./fixtures";

/**
 * Performance recording + instant replay with a REAL mic path: Chromium's fake capture device plays a
 * melody synthesised from the short fixture's chart (no `?demo` singer), so the stage records actual
 * audio through the AudioWorklet tap, scores it, and the results screen offers the replay.
 */

const CHART = "fixtures/charts/Fixture Chór - Mała Chmurka/song.txt";
const WAV = join("e2e", "artifacts", "replay-melody.wav");
const SCREENS = process.env.REPLAY_SCREENS_DIR ?? "/mnt/project-files/screens";

/** Sing the chart: sine + harmonics at each note pitch, `lead` s of silence first (the countdown). */
function synthMelody(lead: number): Buffer {
  const txt = readFileSync(CHART, "utf8");
  const bpm = Number(/#BPM:([\d.,]+)/.exec(txt)![1].replace(",", "."));
  const gap = Number(/#GAP:([\d.,]+)/.exec(txt)![1].replace(",", ".")) / 1000;
  const beat = 60 / (bpm * 4);
  const notes = [...txt.matchAll(/^[:*F]\s+(-?\d+)\s+(\d+)\s+(-?\d+)/gm)].map((m) => ({ start: gap + Number(m[1]) * beat, dur: Number(m[2]) * beat, midi: 60 + Number(m[3]) }));
  const sr = 48000;
  const end = lead + Math.max(...notes.map((n) => n.start + n.dur)) + 2;
  const n = Math.ceil(end * sr);
  const pcm = new Int16Array(n);
  for (const nt of notes) {
    const hz = 440 * 2 ** ((nt.midi - 69) / 12);
    const a = Math.round((lead + nt.start) * sr);
    const len = Math.round(nt.dur * sr * 0.95);
    for (let i = 0; i < len && a + i < n; i++) {
      const env = Math.min(1, i / 480, (len - i) / 480);
      const ph = (2 * Math.PI * hz * i) / sr;
      pcm[a + i] = Math.round(9000 * env * (Math.sin(ph) + 0.35 * Math.sin(2 * ph) + 0.15 * Math.sin(3 * ph)));
    }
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
writeFileSync(WAV, synthMelody(3.2));

/** same browser pick as playwright.config.ts (its launchOptions are replaced below to add the capture file) */
function chromiumPath(): string | undefined {
  if (process.env.E2E_CHROMIUM) return process.env.E2E_CHROMIUM;
  try {
    if (existsSync(chromium.executablePath())) return undefined;
  } catch {
    /* fall through */
  }
  const root = process.env.PLAYWRIGHT_BROWSERS_PATH ?? "/opt/pw-browsers";
  if (!existsSync(root)) return undefined;
  for (const d of readdirSync(root).filter((n) => /^chromium-\d+$/.test(n)).sort().reverse()) {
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
      `--use-file-for-fake-audio-capture=${join(process.cwd(), WAV)}%noloop`,
    ],
  },
});

type ReplayHook = { replayStats: { fed: number; voices: number; overlaySources: number; voicePeak: number }; songTime(): number; phase: string };
const replayInfo = (page: import("@playwright/test").Page) =>
  page.evaluate(() => {
    const r = (window as unknown as { __kstReplay?: ReplayHook }).__kstReplay;
    return r ? { ...r.replayStats, t: r.songTime(), phase: r.phase } : null;
  });

test("record a real-mic run, replay the best moment, save it (web)", async ({ page }) => {
  test.setTimeout(150_000);
  await page.addInitScript(() => {
    localStorage.setItem("karaokey.recordPerformances", "true");
    // the synthesised melody is perfectly in time: no extra mic delay to compensate
    localStorage.setItem("karaokey.micLatencyMs", JSON.stringify({ default: 0 }));
  });
  await openApp(page, { demo: false });
  const sheet = await openSheet(page, SHORT_SONG);
  await sheet.getByRole("button", { name: "Sing", exact: true }).click();

  const cont = page.getByRole("button", { name: /Continue/ });
  await expect(cont).toBeVisible({ timeout: 90_000 });
  const best = page.getByRole("button", { name: /Replay best moment/ });
  await expect(best).toBeVisible();
  await expect(page.getByRole("button", { name: /Play full performance/ })).toBeVisible();
  await expect(cont).toHaveClass(/krs-ready/, { timeout: 15_000 });
  await page.waitForTimeout(2600); // count-up + stars
  mkdirSync(SCREENS, { recursive: true });
  await page.screenshot({ path: join(SCREENS, "replay-results.png") });

  // ---- replay: the stage animates from recorded frames, the recorded voice is in the audio graph
  await best.click();
  const dlg = page.getByRole("dialog", { name: /Replay: Best moment/ });
  await expect(dlg).toBeVisible();
  await expect.poll(async () => (await replayInfo(page))?.phase, { timeout: 15_000 }).toBe("playing");
  const a = (await replayInfo(page))!;
  expect(a.voices, "recorded voice buffer handed to the player").toBeGreaterThanOrEqual(1);
  expect(a.overlaySources, "voice source scheduled in the audio graph").toBeGreaterThanOrEqual(1);
  expect(a.voicePeak, "the recorded voice is the real mic signal, not silence").toBeGreaterThan(0.05);
  await expect.poll(async () => (await replayInfo(page))!.fed, { timeout: 10_000, message: "recorded pitch frames feed the stage" }).toBeGreaterThan(20);
  const canvas = page.locator(".krp-wrap canvas.kst-canvas");
  const shot1 = await canvas.screenshot();
  await page.waitForTimeout(900);
  const shot2 = await canvas.screenshot();
  expect(shot1.equals(shot2), "highway animates during the replay").toBe(false);
  const b = (await replayInfo(page))!;
  expect(b.t).toBeGreaterThan(a.t + 0.5);
  // shoot while the singer's recorded pitch trail is on the highway (a voiced frame in the last 100 ms, 1 s+ in)
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const r = (window as unknown as { __kstReplay?: { prts: { lastWall: number; tLen: number }[] } }).__kstReplay;
          const p = r?.prts[0];
          return !!p && p.tLen > 80 && performance.now() - p.lastWall < 100;
        }),
      { timeout: 15_000, intervals: [50] },
    )
    .toBe(true);
  await page.screenshot({ path: join(SCREENS, "replay-stage.png") });

  // it ends on its own (~15 s window) with Watch again / Back to results
  await expect(dlg.getByRole("button", { name: /Watch again/ })).toBeVisible({ timeout: 25_000 });
  await page.keyboard.press("Escape");
  await expect(dlg).toBeHidden();
  await expect(cont).toBeVisible();

  // ---- saved (setting on): voice + mix in the browser store, playable
  await expect(page.locator(".krs-saved-ok")).toContainText(/Saved 2 recordings/, { timeout: 30_000 });
  const decoded = await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((res, rej) => {
      const r = indexedDB.open("karaokey-recordings", 1);
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    const rows = await new Promise<{ meta: { kind: string; name: string }; blob: Blob }[]>((res, rej) => {
      const r = db.transaction("recs").objectStore("recs").getAll();
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    const ctx = new OfflineAudioContext(1, 1, 48000);
    const out = [];
    for (const row of rows) {
      const buf = await ctx.decodeAudioData(await row.blob.arrayBuffer());
      out.push({ kind: row.meta.kind, name: row.meta.name, type: row.blob.type, sec: buf.duration, ch: buf.numberOfChannels });
    }
    return out;
  });
  expect(decoded.map((d) => d.kind).sort()).toEqual(["mix", "voice"]);
  for (const d of decoded) expect(d.sec, `${d.name} decodes to the song length`).toBeGreaterThan(20);
  expect(decoded.find((d) => d.kind === "mix")!.ch).toBe(2);

  await cont.press("Enter");
  await expect(songList(page)).toBeVisible();
  await mainNav(page, "Settings").click();
  const card = page.getByTestId("recordings-card");
  await expect(card.getByRole("switch", { name: /Record performances/ })).toHaveAttribute("aria-checked", "true");
  await expect(card.getByTestId("recordings-list").locator("li")).toHaveCount(2);
  await card.scrollIntoViewIfNeeded();
  await card.screenshot({ path: join(SCREENS, "replay-settings-recordings.png") });
  await card.getByRole("button", { name: /^Delete .*-mix\./ }).click();
  await expect(card.getByTestId("recordings-list").locator("li")).toHaveCount(1);
});
