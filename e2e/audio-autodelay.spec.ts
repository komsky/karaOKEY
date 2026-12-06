/**
 * Auto-delay from singing, end to end with a real mic pipeline: Chromium's fake capture device plays a
 * synthesised "singer" (harmonic tones on the chart's notes) placed 200 ms after the chart, the stage
 * harness starts the song in step with that file (`?micAlign`), and the auto-delay must move the mic
 * latency from 0 to ~200 ms during the first ~30 s (and leave a latency that is already right alone).
 *
 * Runs against the dev server (the production preview has no harness):
 *   pnpm vite --port 5186 --strictPort --bypass-lock
 *   HARNESS_URL=http://127.0.0.1:5186 pnpm exec playwright test e2e/audio-autodelay.spec.ts
 * Skipped when the dev server is not reachable.
 */
import { test, expect, chromium, type Browser, type Page } from "@playwright/test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildDemoSong } from "../src/stage/dev/demoSong";

const HARNESS = process.env.HARNESS_URL ?? "http://127.0.0.1:5186";
const LAG_MS = 200;
const SR = 48000;
const FILE_SEC = 75;

/** 16-bit mono wav: the demo chart's notes sung `lagMs` late (5 harmonics, -18 dBFS, soft edges, light vibrato) */
function singerWav(lagMs: number): Buffer {
  const song = buildDemoSong(false);
  const n = SR * FILE_SEC;
  const pcm = new Float32Array(n);
  const notes = song.tracks[0].lines.flatMap((l) => l.notes).filter((x) => x.kind !== "freestyle");
  const amp = Math.pow(10, -18 / 20) * Math.SQRT2 / 1.3;
  for (const note of notes) {
    const hz = 440 * Math.pow(2, (note.pitch - 69) / 12);
    const a = Math.round((note.start + lagMs / 1000) * SR);
    const b = Math.min(n, Math.round((note.start + note.duration + lagMs / 1000) * SR));
    const edge = Math.round(0.012 * SR);
    let ph = 0;
    for (let i = a; i < b; i++) {
      const t = (i - a) / SR;
      const env = Math.min(1, (i - a) / edge, (b - i) / edge);
      ph += (2 * Math.PI * hz * (1 + 0.004 * Math.sin(2 * Math.PI * 5.5 * t))) / SR;
      let v = 0;
      for (let k = 1; k <= 5; k++) v += Math.sin(k * ph) / k;
      pcm[i] += v * amp * env;
    }
  }
  // faint room noise so the gate / auto-gain see a realistic floor
  let seed = 1;
  for (let i = 0; i < n; i++) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    pcm[i] += ((seed / 4294967296) * 2 - 1) * 0.0005;
  }
  const buf = Buffer.alloc(44 + n * 2);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + n * 2, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(SR, 24);
  buf.writeUInt32LE(SR * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(pcm[i] * 32767))), 44 + i * 2);
  return buf;
}

async function reachable(): Promise<boolean> {
  try {
    const r = await fetch(`${HARNESS}/src/stage/dev/harness.html`);
    return r.ok;
  } catch {
    return false;
  }
}

interface DevAudio {
  log: { kind: string; ms?: number; conf?: number; from?: number }[];
  singers: { latencyMs?: number; ramping: boolean; collecting: boolean; last: { ms: number; conf: number; voiced: number; match: number; ok: boolean } | null }[];
  mics: { latencyMs?: number; levels?: { rmsDb: number; gainDb: number } }[];
}

async function startSong(browser: Browser, startLatency: number): Promise<Page> {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  const page = await ctx.newPage();
  page.on("console", (m) => {
    if (m.type() === "error") console.log("[page]", m.text());
  });
  await page.goto(`${HARNESS}/src/stage/dev/harness.html?code&micAlign=${FILE_SEC}`);
  // mic is open during the countdown: set the starting latency before the song plays
  await expect.poll(() => page.evaluate(() => (window as any).__kstEngine?.devAudio?.().mics?.[0]?.deviceId ?? null), { timeout: 20_000 }).not.toBeNull();
  await page.evaluate((ms) => (window as any).__kstEngine.devSetLatency(ms), startLatency);
  await expect.poll(() => page.evaluate(() => (window as any).__kstEngine.phase), { timeout: 15_000 }).toBe("playing");
  return page;
}

const devAudio = (page: Page) => page.evaluate(() => (window as any).__kstEngine.devAudio() as DevAudio);

test.describe("auto-delay from singing (fake mic file, 200 ms late)", () => {
  test.describe.configure({ mode: "serial" });
  let browser: Browser;

  test.beforeAll(async () => {
    test.skip(!(await reachable()), `dev server not running at ${HARNESS}`);
    const dir = mkdtempSync(join(tmpdir(), "karaokey-mic-"));
    const wav = join(dir, "singer-200ms.wav");
    writeFileSync(wav, singerWav(LAG_MS));
    browser = await chromium.launch({
      executablePath: process.env.E2E_CHROMIUM,
      args: ["--autoplay-policy=no-user-gesture-required", "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-audio-capture=${wav}`],
    });
  });
  test.afterAll(async () => {
    await browser?.close();
  });

  test("converges from 0 ms to ~200 ms and shows the toast", async () => {
    test.setTimeout(120_000);
    const page = await startSong(browser, 0);
    const t0 = Date.now();
    let toast = "";
    await expect
      .poll(
        async () => {
          const d = await devAudio(page);
          const txt = await page.locator(".kst-toast").textContent().catch(() => null);
          if (txt && /Delay adjusted/.test(txt)) toast = txt;
          return d.log.some((l) => l.kind === "apply") && !d.singers[0].ramping ? "applied" : d.log.map((l) => l.kind).join(",") || "listening";
        },
        { timeout: 80_000, intervals: [1000] },
      )
      .toBe("applied");
    const d = await devAudio(page);
    const align = await page.evaluate(() => (window as any).__kstMicAlign);
    console.log(`auto-delay after ${((Date.now() - t0) / 1000).toFixed(1)} s:`, JSON.stringify({ log: d.log, last: d.singers[0].last, latency: d.mics[0].latencyMs, align }));
    const ms = d.mics[0].latencyMs!;
    expect(ms).toBeGreaterThanOrEqual(LAG_MS - 30);
    expect(ms).toBeLessThanOrEqual(LAG_MS + 50);
    await expect.poll(async () => toast || (await page.locator(".kst-toast").textContent().catch(() => "")), { timeout: 5000 }).toMatch(new RegExp(`Delay adjusted to ${ms} ms`));
    // undo record for Settings
    const rec = await page.evaluate(() => JSON.parse(localStorage.getItem("karaokey.autoDelayLast") || "null"));
    expect(rec).toMatchObject({ from: 0, to: ms });
    await page.screenshot({ path: "e2e/artifacts/audio-autodelay.png" });
    await page.context().close();
  });

  test("leaves a latency that is already right alone", async () => {
    test.setTimeout(120_000);
    const page = await startSong(browser, LAG_MS + 10);
    await expect.poll(async () => (await devAudio(page)).log.map((l) => l.kind).join(","), { timeout: 80_000, intervals: [1000] }).toMatch(/keep|apply|giveup/);
    const d = await devAudio(page);
    console.log("second run:", JSON.stringify({ log: d.log, latency: d.mics[0].latencyMs }));
    expect(d.log[0].kind).toBe("keep");
    expect(d.mics[0].latencyMs).toBe(LAG_MS + 10);
    await page.context().close();
  });
});
