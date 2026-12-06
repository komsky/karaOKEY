/**
 * Cover images for the library grid.
 *
 * Thumbnails: real covers are downscaled once to ~320 px (JPEG) so 500 cards do not decode 500 full-size
 * images. Cached in memory, plus
 *  - web: IndexedDB (`karaokey-thumbs`), keyed by the cover URL (or `<songId>|<cover>` for blob URLs);
 *  - desktop: a file next to the song, `<songDir>/.karaokey/cover-320-<hash>.jpg`, written with the
 *    `write_bytes` command and read back through the asset protocol.
 *
 * Generated covers: songs without cover art get a deterministic canvas render (neon gradient blobs, rings,
 * equaliser bars and the title set in Space Grotesk), cached in memory as blob URLs. Work is queued and
 * time-sliced (a few ms per frame) so scrolling stays at 60 fps while new cards appear.
 */
import type { SongEntry } from "../chart/types";
import { platform } from "../platform";
import { joinPath } from "../platform/common";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";

export const THUMB_PX = 320;
const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

/* ------------------------------------------------------------------ helpers */

export function hashStr(s: string) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** Theme palettes: [accent A, accent B, deep background]. */
export const PALETTES: [string, string, string][] = [
  ["#FF3D8B", "#6B2BFF", "#14082E"],
  ["#3DE0FF", "#7B3DFF", "#0B0A2A"],
  ["#FFC53D", "#FF3D8B", "#2A0B26"],
  ["#7CF0A9", "#2B7BFF", "#071A2A"],
  ["#FF8A3D", "#C23DFF", "#1E0A2A"],
  ["#A98BFF", "#3DE0FF", "#0E0B2F"],
  ["#FF5D6C", "#FFC53D", "#2A0B12"],
];

export function paletteFor(title: string, artist: string) {
  const h = hashStr(title + "|" + artist);
  return { h, pal: PALETTES[h % PALETTES.length]! };
}

/** Cheap CSS stand-in shown while a cover renders (same palette, no pop). */
export function placeholderBackground(title: string, artist: string): string {
  const { h, pal } = paletteFor(title, artist);
  const [a, b, bg] = pal;
  const x = 20 + ((h >> 8) % 50);
  const y = 15 + ((h >> 12) % 40);
  return `radial-gradient(circle at ${x}% ${y}%, ${a}cc 0%, ${b}88 38%, ${bg} 75%), ${bg}`;
}

/* ------------------------------------------------------------------ frame-sliced work queue */

type Job = () => Promise<void> | void;
const queue: Job[] = [];
let pumping = false;
let running = 0;
const MAX_ASYNC = 3;
const BUDGET_MS = 6;

function pump() {
  if (pumping) return;
  pumping = true;
  const tick = () => {
    const t0 = performance.now();
    while (queue.length && running < MAX_ASYNC && performance.now() - t0 < BUDGET_MS) {
      const job = queue.shift()!;
      running++;
      Promise.resolve()
        .then(job)
        .catch(() => undefined)
        .finally(() => {
          running--;
          if (queue.length) pump();
        });
    }
    if (queue.length && running < MAX_ASYNC) requestAnimationFrame(tick);
    else pumping = false;
  };
  requestAnimationFrame(tick);
}

function schedule<T>(fn: () => Promise<T> | T): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    queue.push(() => Promise.resolve().then(fn).then(resolve, reject));
    pump();
  });
}

/* ------------------------------------------------------------------ IndexedDB (web) */

let dbp: Promise<IDBDatabase | null> | null = null;
function db(): Promise<IDBDatabase | null> {
  if (dbp) return dbp;
  dbp = new Promise((resolve) => {
    if (typeof indexedDB === "undefined") return resolve(null);
    try {
      const req = indexedDB.open("karaokey-thumbs", 1);
      req.onupgradeneeded = () => req.result.createObjectStore("thumbs");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbp;
}
async function idbGet(key: string): Promise<Blob | undefined> {
  const d = await db();
  if (!d) return undefined;
  return new Promise((resolve) => {
    try {
      const r = d.transaction("thumbs").objectStore("thumbs").get(key);
      r.onsuccess = () => resolve(r.result instanceof Blob ? r.result : undefined);
      r.onerror = () => resolve(undefined);
    } catch {
      resolve(undefined);
    }
  });
}
async function idbPut(key: string, b: Blob) {
  const d = await db();
  if (!d) return;
  try {
    d.transaction("thumbs", "readwrite").objectStore("thumbs").put(b, key);
  } catch {
    /* quota etc.: memory cache still works */
  }
}

/* ------------------------------------------------------------------ desktop file cache */

async function tauriThumbPath(e: SongEntry, rel: string) {
  return joinPath(e.folder, ".karaokey", `cover-${THUMB_PX}-${hashStr(rel).toString(36)}.jpg`);
}
async function tauriWrite(path: string, data: Uint8Array) {
  try {
    await invoke("write_bytes", data, { headers: { path: encodeURIComponent(path) } });
  } catch {
    await invoke("write_bytes", { path, data: Array.from(data) });
  }
}
async function tauriUrl(path: string) {
  return convertFileSrc(path);
}

/* ------------------------------------------------------------------ downscale */

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.decoding = "async";
    img.crossOrigin = url.startsWith("http") && !url.startsWith(location.origin) ? "anonymous" : null;
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("cover load failed"));
    img.src = url;
  });
}

function canvasBlob(c: HTMLCanvasElement, type = "image/jpeg", q = 0.84): Promise<Blob> {
  return new Promise((resolve, reject) => c.toBlob((b) => (b ? resolve(b) : reject(new Error("toBlob failed"))), type, q));
}

/** Downscale so the short side is `px` (never upscales); returns null when already small enough. */
export async function downscale(url: string, px = THUMB_PX): Promise<Blob | null> {
  const img = await loadImage(url);
  const w = img.naturalWidth;
  const h = img.naturalHeight;
  const s = px / Math.min(w, h);
  if (!(s < 0.95)) return null;
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(w * s));
  c.height = Math.max(1, Math.round(h * s));
  const g = c.getContext("2d");
  if (!g) return null;
  g.imageSmoothingQuality = "high";
  g.drawImage(img, 0, 0, c.width, c.height);
  return canvasBlob(c);
}

/* ------------------------------------------------------------------ thumbnails */

const thumbs = new Map<string, string>();
const thumbJobs = new Map<string, Promise<string | undefined>>();
export const coverStats = { thumbsMade: 0, thumbsFromCache: 0, generated: 0 };

function coverRel(e: SongEntry) {
  return e.song.header.cover ?? "";
}
/** Memory-cache key for a song's real cover ("" when it has none). */
export function thumbKey(e: SongEntry): string {
  const rel = coverRel(e);
  if (!rel && !e.coverUrl) return "";
  if (e.coverUrl && !e.coverUrl.startsWith("blob:")) return e.coverUrl;
  return `${e.id}|${rel}`;
}

export function cachedThumb(e: SongEntry): string | undefined {
  const k = thumbKey(e);
  return k ? thumbs.get(k) : undefined;
}

async function sourceUrl(e: SongEntry): Promise<string | undefined> {
  if (e.coverUrl) return e.coverUrl;
  const rel = coverRel(e);
  return rel ? platform.fileUrl(e, rel) : undefined;
}

async function makeThumb(e: SongEntry, key: string): Promise<string | undefined> {
  const src = await sourceUrl(e);
  if (!src) return undefined;
  if (isTauri) {
    const path = await tauriThumbPath(e, coverRel(e) || src);
    const cachedUrl = await tauriUrl(path);
    try {
      const r = await fetch(cachedUrl);
      if (r.ok && Number(r.headers.get("content-length") ?? 1) > 0) {
        coverStats.thumbsFromCache++;
        return cachedUrl;
      }
    } catch {
      /* not cached yet */
    }
    const blob = await schedule(() => downscale(src));
    if (!blob) return src;
    coverStats.thumbsMade++;
    void blob.arrayBuffer().then((b) => tauriWrite(path, new Uint8Array(b))).catch(() => undefined);
    return URL.createObjectURL(blob);
  }
  const stored = await idbGet(key);
  if (stored) {
    coverStats.thumbsFromCache++;
    return URL.createObjectURL(stored);
  }
  const blob = await schedule(() => downscale(src));
  if (!blob) return src; // already small
  coverStats.thumbsMade++;
  void idbPut(key, blob);
  return URL.createObjectURL(blob);
}

/** URL of the ~320 px thumbnail of a song's real cover (undefined when it has none or it failed). */
export function getThumb(e: SongEntry): Promise<string | undefined> {
  const key = thumbKey(e);
  if (!key) return Promise.resolve(undefined);
  const hit = thumbs.get(key);
  if (hit) return Promise.resolve(hit);
  let job = thumbJobs.get(key);
  if (!job) {
    job = makeThumb(e, key)
      .catch(async () => sourceUrl(e).catch(() => undefined))
      .then((u) => {
        if (u) thumbs.set(key, u);
        thumbJobs.delete(key);
        return u;
      });
    thumbJobs.set(key, job);
  }
  return job;
}

/* ------------------------------------------------------------------ generated covers */

const generated = new Map<string, string>();
const genJobs = new Map<string, Promise<string | undefined>>();
let fontsReady: Promise<unknown> | null = null;

function waitFonts() {
  if (!fontsReady) {
    const f = typeof document !== "undefined" ? document.fonts : undefined;
    fontsReady = f
      ? Promise.race([
          Promise.all([f.load("700 64px 'Space Grotesk'"), f.load("600 20px Inter")]).catch(() => undefined),
          new Promise((r) => setTimeout(r, 1500)),
        ])
      : Promise.resolve();
  }
  return fontsReady;
}

const genKey = (title: string, artist: string, px: number) => `${px}|${title}|${artist}`;

export function cachedGenerated(title: string, artist: string, px = THUMB_PX): string | undefined {
  return generated.get(genKey(title, artist, px));
}

/** Word-wrap `text` into at most `maxLines` lines of `maxW` px; shrinks the font until it fits. */
function fitTitle(g: CanvasRenderingContext2D, text: string, maxW: number, maxLines: number, start: number, min: number) {
  const words = text.split(/\s+/).filter(Boolean);
  for (let size = start; size >= min; size -= 2) {
    g.font = `700 ${size}px 'Space Grotesk', 'Inter', system-ui, sans-serif`;
    const lines: string[] = [];
    let cur = "";
    let ok = true;
    for (const w of words) {
      const next = cur ? cur + " " + w : w;
      if (g.measureText(next).width <= maxW) cur = next;
      else {
        if (cur) lines.push(cur);
        cur = w;
        if (g.measureText(w).width > maxW) ok = false;
      }
    }
    if (cur) lines.push(cur);
    if (ok && lines.length <= maxLines) return { size, lines };
  }
  // last resort: ellipsize at the minimum size
  g.font = `700 ${min}px 'Space Grotesk', 'Inter', system-ui, sans-serif`;
  let s = text;
  while (s.length > 1 && g.measureText(s + "…").width > maxW) s = s.slice(0, -1);
  return { size: min, lines: [s + "…"] };
}

/** Draw a generated cover onto a canvas (deterministic for title + artist). */
export function drawGeneratedCover(c: HTMLCanvasElement, title: string, artist: string, px = THUMB_PX) {
  c.width = px;
  c.height = px;
  const g = c.getContext("2d");
  if (!g) return;
  const { h, pal } = paletteFor(title, artist);
  const [a, b, bg] = pal;
  const u = px / 100; // 1% of the cover
  const R = (n: number) => ((h >>> n) & 0xff) / 255;

  g.fillStyle = bg;
  g.fillRect(0, 0, px, px);

  // two glowing blobs
  const blob = (x: number, y: number, r: number, col: string, alpha: number) => {
    const gr = g.createRadialGradient(x, y, 0, x, y, r);
    gr.addColorStop(0, col + Math.round(alpha * 255).toString(16).padStart(2, "0"));
    gr.addColorStop(1, col + "00");
    g.fillStyle = gr;
    g.fillRect(0, 0, px, px);
  };
  const cx = (25 + R(3) * 50) * u;
  const cy = (12 + R(11) * 30) * u;
  blob(cx, cy, 78 * u, a, 0.95);
  blob((70 - R(5) * 50) * u, (75 + R(17) * 20) * u, 70 * u, b, 0.8);

  // diagonal sheen
  const ang = R(9) * Math.PI;
  const sx = Math.cos(ang) * px;
  const sy = Math.sin(ang) * px;
  const sheen = g.createLinearGradient(px / 2 - sx / 2, px / 2 - sy / 2, px / 2 + sx / 2, px / 2 + sy / 2);
  sheen.addColorStop(0, "rgba(255,255,255,0)");
  sheen.addColorStop(0.5, "rgba(255,255,255,0.07)");
  sheen.addColorStop(1, "rgba(255,255,255,0)");
  g.fillStyle = sheen;
  g.fillRect(0, 0, px, px);

  // sound rings
  g.lineWidth = Math.max(1, 0.6 * u);
  [14, 25, 37, 51, 67].forEach((r, i) => {
    g.strokeStyle = `rgba(255,255,255,${0.22 - i * 0.035})`;
    g.beginPath();
    g.arc(cx, cy, r * u, 0, Math.PI * 2);
    g.stroke();
  });

  // equaliser bars along the bottom
  const bars = 26;
  const bw = (100 / bars) * u;
  const eq = g.createLinearGradient(0, px, px, px);
  eq.addColorStop(0, a);
  eq.addColorStop(1, b);
  g.fillStyle = eq;
  g.globalAlpha = 0.45;
  for (let i = 0; i < bars; i++) {
    const v = (6 + (((h >>> (i % 24)) ^ Math.imul(i + 1, 2654435761)) >>> 0) % 14) * u;
    g.fillRect(i * bw + bw * 0.25, px - v, bw * 0.5, v);
  }
  g.globalAlpha = 1;

  // vignette for text contrast
  const vg = g.createLinearGradient(0, px * 0.3, 0, px);
  vg.addColorStop(0, "rgba(8,6,20,0)");
  vg.addColorStop(1, "rgba(8,6,20,0.55)");
  g.fillStyle = vg;
  g.fillRect(0, 0, px, px);

  // typography: artist eyebrow + title, left aligned in the middle band (clear of card badges/score)
  const left = 9 * u;
  const maxW = 82 * u;
  const t = fitTitle(g, title.trim() || "KaraOKEY", maxW, 3, Math.round(15 * u), Math.round(7.5 * u));
  const lh = t.size * 0.98;
  const blockH = t.lines.length * lh;
  const top = Math.min(78 * u - blockH, 34 * u);
  g.textBaseline = "alphabetic";
  g.shadowColor = "rgba(0,0,0,0.45)";
  g.shadowBlur = 3 * u;
  if (artist.trim()) {
    g.font = `600 ${Math.round(4.3 * u)}px Inter, system-ui, sans-serif`;
    g.fillStyle = "rgba(255,255,255,0.78)";
    let s = artist.trim().toUpperCase();
    const spaced = (txt: string) => [...txt].join(String.fromCharCode(8202));
    while (s.length > 1 && g.measureText(spaced(s)).width > maxW) s = s.slice(0, -1);
    g.fillText(spaced(s), left, top - 2.4 * u);
  }
  g.font = `700 ${t.size}px 'Space Grotesk', 'Inter', system-ui, sans-serif`;
  const tg = g.createLinearGradient(left, 0, left + maxW, 0);
  tg.addColorStop(0, "#ffffff");
  tg.addColorStop(1, "#fff4fb");
  g.fillStyle = tg;
  t.lines.forEach((ln, i) => g.fillText(ln, left - t.size * 0.04, top + t.size * 0.86 + i * lh));
  g.shadowBlur = 0;
  // accent underline
  g.fillStyle = a;
  g.fillRect(left, top + blockH + 2.6 * u, 12 * u, 1.1 * u);
}

/** Blob URL of the generated cover (cached; the canvas work is time-sliced). */
export function getGenerated(title: string, artist: string, px = THUMB_PX): Promise<string | undefined> {
  const key = genKey(title, artist, px);
  const hit = generated.get(key);
  if (hit) return Promise.resolve(hit);
  let job = genJobs.get(key);
  if (!job) {
    job = waitFonts()
      .then(() =>
        schedule(async () => {
          if (typeof document === "undefined") return undefined;
          const c = document.createElement("canvas");
          drawGeneratedCover(c, title, artist, px);
          const blob = await canvasBlob(c, "image/jpeg", 0.88);
          coverStats.generated++;
          return URL.createObjectURL(blob);
        }),
      )
      .catch(() => undefined)
      .then((u) => {
        if (u) generated.set(key, u);
        genJobs.delete(key);
        return u;
      });
    genJobs.set(key, job);
  }
  return job;
}
