import { mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright";
import type { BrowserContext, CDPSession } from "@playwright/test";
import { test, expect, openSheet, songList, fastForward, waitPhase, SHORT_SONG, FIXTURES, type Page } from "./fixtures";

/**
 * Performance + memory budget (docs/performance.md has the numbers and how to read them).
 *
 * - startup: navigation -> library grid interactive (song cards rendered), cold (fresh context: empty
 *   HTTP cache) and warm (reload), plus the JS shipped before the library is usable;
 * - render: the sing loop at 4K (script ms per frame, JS bytes allocated per second, React commits);
 * - party night: 10 songs in a row (demo singer, shortest fixture, fast-forwarded near the end) with
 *   heap / DOM / Web Audio / media / timer counts after each one. Heap growth must stay < 30 MB.
 *
 * Results land in e2e/artifacts/perf.json (PERF_OUT overrides) so before/after runs can be compared.
 */

const OUT = process.env.PERF_OUT ?? "e2e/artifacts/perf.json";
const results: Record<string, unknown> = existsSync(OUT) && process.env.PERF_MERGE ? JSON.parse(readFileSync(OUT, "utf8")) : {};
function report(key: string, value: unknown) {
  results[key] = value;
  mkdirSync("e2e/artifacts", { recursive: true });
  writeFileSync(OUT, JSON.stringify(results, null, 2));
  console.log(`[perf] ${key}: ${JSON.stringify(value)}`);
}

/** same browser pick as playwright.config.ts (its launchOptions are replaced below to add memory flags) */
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
      "--enable-precise-memory-info",
      "--js-flags=--expose-gc",
    ],
  },
});

/**
 * In-page instrumentation (runs before the app): counts live Web Audio nodes / AudioBuffers (via
 * FinalizationRegistry, so "live" = not yet garbage collected), live media tracks, object URLs not
 * revoked, active intervals, rAF callbacks per second, workers, and React commits (devtools hook).
 */
function instrument() {
  type Counter = { live: number; made: number; bytes?: number };
  const w = window as unknown as Record<string, unknown>;
  const stats: Record<string, Counter> = {};
  const counter = (k: string) => (stats[k] ??= { live: 0, made: 0, bytes: 0 });
  const reg = new FinalizationRegistry<{ k: string; bytes: number }>(({ k, bytes }) => {
    const c = counter(k);
    c.live--;
    c.bytes = (c.bytes ?? 0) - bytes;
  });
  const track = (k: string, o: object, bytes = 0) => {
    const c = counter(k);
    c.live++;
    c.made++;
    c.bytes = (c.bytes ?? 0) + bytes;
    reg.register(o, { k, bytes });
    return o;
  };
  const bufBytes = (b: AudioBuffer) => b.length * b.numberOfChannels * 4;
  const AC = window.AudioContext;
  if (AC) {
    const P = BaseAudioContext.prototype as unknown as Record<string, (...a: unknown[]) => unknown>;
    for (const name of Object.getOwnPropertyNames(P)) {
      if (!/^create(?!Buffer$|PeriodicWave)/.test(name)) continue;
      const orig = P[name];
      if (typeof orig !== "function") continue;
      P[name] = function (this: unknown, ...a: unknown[]) {
        const n = orig.apply(this, a) as object;
        return track("audioNodes", n);
      };
    }
    const cb = P.createBuffer;
    P.createBuffer = function (this: unknown, ...a: unknown[]) {
      const b = cb.apply(this, a) as AudioBuffer;
      return track("audioBuffers", b, bufBytes(b));
    };
    const dec = P.decodeAudioData as (...a: unknown[]) => Promise<AudioBuffer>;
    P.decodeAudioData = function (this: unknown, ...a: unknown[]) {
      return dec.apply(this, a).then((b) => track("audioBuffers", b, bufBytes(b)) as AudioBuffer);
    };
    const AWN = window.AudioWorkletNode;
    if (AWN) {
      window.AudioWorkletNode = class extends AWN {
        constructor(...a: ConstructorParameters<typeof AudioWorkletNode>) {
          super(...a);
          track("audioNodes", this);
        }
      } as typeof AudioWorkletNode;
    }
    window.AudioContext = class extends AC {
      constructor(...a: ConstructorParameters<typeof AudioContext>) {
        super(...a);
        track("audioContexts", this);
      }
    } as typeof AudioContext;
  }
  // media tracks still running
  const liveTracks = new Set<MediaStreamTrack>();
  const md = navigator.mediaDevices;
  if (md?.getUserMedia) {
    const gum = md.getUserMedia.bind(md);
    md.getUserMedia = async (c) => {
      const s = await gum(c);
      for (const t of s.getTracks()) liveTracks.add(t);
      return s;
    };
  }
  // object URLs
  const urls = new Set<string>();
  const cou = URL.createObjectURL.bind(URL);
  const rou = URL.revokeObjectURL.bind(URL);
  URL.createObjectURL = (o: Blob | MediaSource) => {
    const u = cou(o);
    urls.add(u);
    return u;
  };
  URL.revokeObjectURL = (u: string) => {
    urls.delete(u);
    rou(u);
  };
  // intervals
  const intervals = new Set<number>();
  const si = window.setInterval.bind(window);
  const ci = window.clearInterval.bind(window);
  window.setInterval = ((h: TimerHandler, ms?: number, ...a: unknown[]) => {
    const id = si(h, ms, ...a);
    intervals.add(id);
    return id;
  }) as typeof setInterval;
  window.clearInterval = ((id?: number) => {
    if (id !== undefined) intervals.delete(id);
    ci(id);
  }) as typeof clearInterval;
  // workers
  const W = window.Worker;
  if (W) {
    let liveWorkers = 0;
    window.Worker = class extends W {
      constructor(...a: ConstructorParameters<typeof Worker>) {
        super(...a);
        liveWorkers++;
        counter("workers").made++;
        counter("workers").live = liveWorkers;
      }
      terminate() {
        liveWorkers--;
        counter("workers").live = liveWorkers;
        super.terminate();
      }
    } as typeof Worker;
  }
  // rAF callbacks per frame (a leaked loop shows up as > 0 while the app is idle)
  let rafCalls = 0;
  let rafMs = 0;
  const raf = window.requestAnimationFrame.bind(window);
  window.requestAnimationFrame = (cb: FrameRequestCallback) =>
    raf((t) => {
      rafCalls++;
      const t0 = performance.now();
      try {
        cb(t);
      } finally {
        rafMs += performance.now() - t0;
      }
    });
  // React commits (production builds still call the devtools hook)
  let commits = 0;
  w.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    supportsFiber: true,
    isDisabled: false,
    renderers: new Map(),
    inject(r: unknown) {
      const m = (this as { renderers: Map<number, unknown> }).renderers;
      m.set(m.size + 1, r);
      return m.size;
    },
    onCommitFiberRoot() {
      commits++;
    },
    onCommitFiberUnmount() {},
    onPostCommitFiberRoot() {},
    checkDCE() {},
  };
  // library interactive: the first frame with every fixture card in the grid
  const poll = () => {
    const n = document.querySelectorAll('[aria-label="Songs"] [role="button"], [aria-label="Songs"] button').length;
    if (n >= 4) {
      w.__libReady = performance.now();
      return;
    }
    raf(poll);
  };
  raf(poll);
  w.__perf = {
    snapshot() {
      const out: Record<string, unknown> = {};
      for (const [k, c] of Object.entries(stats)) out[k] = { live: c.live, made: c.made, ...(c.bytes ? { mb: Math.round((c.bytes / 1048576) * 10) / 10 } : {}) };
      out.liveTracks = [...liveTracks].filter((t) => t.readyState === "live").length;
      out.objectUrls = urls.size;
      out.intervals = intervals.size;
      return out;
    },
    raf() {
      const r = { calls: rafCalls, ms: rafMs };
      rafCalls = 0;
      rafMs = 0;
      return r;
    },
    commits() {
      const c = commits;
      commits = 0;
      return c;
    },
  };
}

type Snap = Record<string, unknown>;
const snap = (page: Page) => page.evaluate(() => (window as unknown as { __perf: { snapshot(): Snap } }).__perf.snapshot());

async function gc(page: Page, cdp: CDPSession) {
  // twice + a turn of the event loop so FinalizationRegistry callbacks run
  for (let i = 0; i < 3; i++) {
    await cdp.send("HeapProfiler.collectGarbage");
    await page.evaluate(() => new Promise((r) => setTimeout(r, 50)));
  }
}

async function heap(page: Page, cdp: CDPSession) {
  await gc(page, cdp);
  const used = await page.evaluate(() => (performance as unknown as { memory: { usedJSHeapSize: number } }).memory.usedJSHeapSize);
  const dom = (await cdp.send("Memory.getDOMCounters")) as { documents: number; nodes: number; jsEventListeners: number };
  return { heapMB: Math.round((used / 1048576) * 10) / 10, domNodes: dom.nodes, listeners: dom.jsEventListeners, documents: dom.documents, ...(await snap(page)) };
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[s.length >> 1] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};

async function libReady(page: Page) {
  await expect(songList(page).getByRole("button")).toHaveCount(FIXTURES.length, { timeout: 20_000 });
  await page.waitForFunction(() => typeof (window as unknown as { __libReady?: number }).__libReady === "number");
  return page.evaluate(() => {
    const w = window as unknown as { __libReady: number };
    const res = performance.getEntriesByType("resource") as PerformanceResourceTiming[];
    const js = res.filter((r) => /\.js(\?|$)/.test(r.name) && r.startTime < w.__libReady);
    const css = res.filter((r) => /\.css(\?|$)/.test(r.name) && r.startTime < w.__libReady);
    const fonts = res.filter((r) => /\.woff2?(\?|$)/.test(r.name) && r.startTime < w.__libReady);
    const kb = (rs: PerformanceResourceTiming[]) => Math.round(rs.reduce((a, r) => a + (r.decodedBodySize || 0), 0) / 1024);
    const mark = (n: string) => {
      const m = performance.getEntriesByName(n)[0]?.startTime;
      return m === undefined ? undefined : Math.round(m);
    };
    const lp = (window as unknown as { __karaokeyPerf?: { listSongsMs?: number; listSongsDoneAt?: number } }).__karaokeyPerf ?? {};
    const songsAt = lp.listSongsDoneAt;
    return {
      ms: Math.round(w.__libReady),
      appEval: mark("kk:app-eval"),
      listStart: songsAt !== undefined && lp.listSongsMs !== undefined ? Math.round(songsAt - lp.listSongsMs) : undefined,
      listDone: songsAt !== undefined ? Math.round(songsAt) : undefined,
      jsFiles: js.length,
      jsKB: kb(js),
      cssKB: kb(css),
      fonts: fonts.length,
    };
  });
}

test.describe("performance", () => {
  test.describe.configure({ mode: "serial" });

  test("startup: time to library interactive (cold + warm)", async ({ browser }) => {
    test.setTimeout(120_000);
    const N = Number(process.env.PERF_RUNS ?? 5);
    const cold: Awaited<ReturnType<typeof libReady>>[] = [];
    const warm: Awaited<ReturnType<typeof libReady>>[] = [];
    // CPU x4: closer to a busy WebView2 on a small PC, and makes script cost visible over I/O noise
    const slowCold: typeof cold = [];
    const slowWarm: typeof cold = [];
    for (let i = 0; i <= N; i++) {
      for (const rate of [1, 4]) {
        const ctx: BrowserContext = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
        await ctx.addInitScript(() => localStorage.setItem("karaokey.firstRunDone", "true"));
        await ctx.addInitScript(instrument);
        const page = await ctx.newPage();
        if (rate > 1) await (await ctx.newCDPSession(page)).send("Emulation.setCPUThrottlingRate", { rate });
        await page.goto("/?demo");
        const c = await libReady(page);
        await page.reload();
        const w = await libReady(page);
        await ctx.close();
        if (i === 0) continue; // the first launch warms the browser + server
        (rate > 1 ? slowCold : cold).push(c);
        (rate > 1 ? slowWarm : warm).push(w);
      }
    }
    const sum = (xs: typeof cold) => ({
      medianMs: median(xs.map((x) => x.ms)),
      appEvalMs: median(xs.map((x) => x.appEval ?? NaN)),
      listSongsMs: median(xs.map((x) => (x.listDone ?? NaN) - (x.listStart ?? NaN))),
      runs: xs.map((x) => x.ms),
      jsFiles: xs[0].jsFiles,
      jsKB: xs[0].jsKB,
      cssKB: xs[0].cssKB,
      fonts: xs[0].fonts,
    });
    report("startup", { cold: sum(cold), warm: sum(warm), cpu4xCold: sum(slowCold), cpu4xWarm: sum(slowWarm) });
    // generous ceiling: CI machines are slow; the doc tracks the real numbers
    expect(median(cold.map((x) => x.ms))).toBeLessThan(5000);
  });

  test("render: sing loop at 4K", async ({ browser }) => {
    test.setTimeout(120_000);
    const ctx = await browser.newContext({ viewport: { width: 3840, height: 2160 }, deviceScaleFactor: 1 });
    await ctx.addInitScript(() => localStorage.setItem("karaokey.firstRunDone", "true"));
    await ctx.addInitScript(instrument);
    const page = await ctx.newPage();
    const cdp = await ctx.newCDPSession(page);
    await page.goto("/?demo");
    await libReady(page);
    const sheet = await openSheet(page, "Neon Kettle");
    await sheet.getByRole("button", { name: "Sing", exact: true }).click();
    await waitPhase(page, "playing", 30_000);
    await page.waitForTimeout(1500);
    // reset counters, then sample 6 s of singing
    await page.evaluate(() => {
      const p = (window as unknown as { __perf: { raf(): unknown; commits(): number } }).__perf;
      p.raf();
      p.commits();
    });
    await cdp.send("HeapProfiler.enable");
    await cdp.send("HeapProfiler.startSampling", { samplingInterval: 4096, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true } as never);
    const stats: { jsMs: number; jsMaxMs: number; fps: number }[] = [];
    const t0 = Date.now();
    for (let i = 0; i < 6; i++) {
      await page.waitForTimeout(1000);
      stats.push(await page.evaluate(() => (window as unknown as { __stageStats: { jsMs: number; jsMaxMs: number; fps: number } }).__stageStats));
    }
    const secs = (Date.now() - t0) / 1000;
    const { profile } = (await cdp.send("HeapProfiler.stopSampling")) as { profile: { head: SampleNode } };
    type SampleNode = { selfSize: number; callFrame: { functionName: string; url: string; lineNumber: number; columnNumber?: number }; children: SampleNode[] };
    let total = 0;
    const byFn = new Map<string, number>();
    const walk = (n: SampleNode) => {
      total += n.selfSize;
      if (n.selfSize) {
        const k = `${n.callFrame.functionName || "(anon)"} ${n.callFrame.url.split("/").pop()}:${n.callFrame.lineNumber}:${(n.callFrame as { columnNumber?: number }).columnNumber ?? 0}`;
        byFn.set(k, (byFn.get(k) ?? 0) + n.selfSize);
      }
      n.children.forEach(walk);
    };
    walk(profile.head);
    const rafStats = await page.evaluate(() => (window as unknown as { __perf: { raf(): { calls: number; ms: number } } }).__perf.raf());
    const commits = await page.evaluate(() => (window as unknown as { __perf: { commits(): number } }).__perf.commits());
    const frames = stats.reduce((a, s) => a + s.fps, 0);
    report("render4k", {
      stageJsMsPerFrame: Math.round((stats.reduce((a, s) => a + s.jsMs, 0) / stats.length) * 100) / 100,
      stageJsMaxMs: Math.max(...stats.map((s) => s.jsMaxMs)),
      rafMsPerFrame: Math.round((rafStats.ms / Math.max(1, frames)) * 100) / 100,
      fps: Math.round((frames / stats.length) * 10) / 10,
      allocKBPerSec: Math.round(total / 1024 / secs),
      topAllocators: [...byFn.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([k, v]) => `${Math.round(v / 1024 / secs)} KB/s ${k}`),
      reactCommitsPerSec: Math.round((commits / secs) * 10) / 10,
    });
    await page.keyboard.press("Escape");
    await ctx.close();
  });

  test("party night: 10 songs without leaking", async ({ browser }) => {
    test.setTimeout(600_000);
    const ctx = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
    await ctx.addInitScript(() => localStorage.setItem("karaokey.firstRunDone", "true"));
    await ctx.addInitScript(instrument);
    const page = await ctx.newPage();
    const cdp = await ctx.newCDPSession(page);
    // the real mic path (Chromium's fake capture device: AudioWorklet taps, recorder, MediaStream),
    // not the demo singer; ?micAlign exposes the stage's dev hook used to fast-forward
    await page.goto("/?micAlign");
    await libReady(page);
    const rows: Snap[] = [];
    rows.push({ song: 0, ...(await heap(page, cdp)) });
    const SONGS = Number(process.env.PERF_SONGS ?? 10);
    for (let i = 1; i <= SONGS; i++) {
      console.log(`[perf] party night: song ${i}`);
      const sheet = await openSheet(page, SHORT_SONG);
      await sheet.getByRole("button", { name: "Sing", exact: true }).click();
      await waitPhase(page, "playing", 30_000);
      await page.waitForTimeout(1500);
      // every third song: a speed change so the time-stretch path (worker + cached buffers) runs too
      if (i % 3 === 0) {
        await page.keyboard.press("Escape");
        await waitPhase(page, "paused");
        await page.getByRole("menuitem", { name: /Practice/ }).click();
        await waitPhase(page, "playing");
        await page.keyboard.press("l"); // loop off, so the fast-forward below reaches the end
        await page.keyboard.press("s");
        await page.waitForTimeout(2500);
      }
      expect(await fastForward(page, 2)).toBe(true);
      const cont = page.getByRole("button", { name: /Continue/ });
      await expect(cont).toBeVisible({ timeout: 30_000 });
      await expect(cont).toHaveClass(/krs-ready/, { timeout: 15_000 });
      // open and close the instant replay on some songs (voice overlay buffers)
      const replay = page.locator("[data-replay-btn=best]");
      if (i % 2 === 0 && (await replay.count())) {
        await replay.click();
        await page.waitForTimeout(1500);
        await page.keyboard.press("Escape");
        await expect(page.locator(".krp-wrap, .kst-replay")).toHaveCount(0, { timeout: 10_000 });
      }
      await cont.click();
      await expect(songList(page)).toBeVisible();
      await page.waitForTimeout(500);
      rows.push({ song: i, ...(await heap(page, cdp)) });
    }
    // idle: no animation loops left running at the library
    await page.evaluate(() => (window as unknown as { __perf: { raf(): unknown } }).__perf.raf());
    await page.waitForTimeout(2000);
    const idleRaf = await page.evaluate(() => (window as unknown as { __perf: { raf(): { calls: number } } }).__perf.raf());
    const h1 = rows[1].heapMB as number;
    const hN = rows[rows.length - 1].heapMB as number;
    report("partyNight", { growthMB: Math.round((hN - h1) * 10) / 10, idleRafPerSec: Math.round(idleRaf.calls / 2), rows });
    expect(hN - h1, "JS heap growth from song 1 to song 10").toBeLessThan(30);
    const last = rows[rows.length - 1] as { liveTracks: number; audioBuffers?: { mb?: number } };
    expect(last.liveTracks, "mic tracks still running at the library").toBe(0);
    await ctx.close();
  });
});
