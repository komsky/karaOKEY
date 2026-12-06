/**
 * Per-song stage themes: a background style picked from the song's style tags (Suno "styleTags",
 * #GENRE) and a palette mixed from the style's base colours and the cover art's dominant colours.
 * Pure functions (no DOM) so they are unit-testable; `coverColors()` is the only browser helper.
 */

export type BgStyle = "classic" | "sunset" | "neon" | "rock" | "aurora";

export interface Theme {
  style: BgStyle;
  /** three accent colours (hex), strongest first */
  accents: [string, string, string];
  /** very dark base colour of the stage */
  base: string;
  /** background is bright behind the lyrics: use the high-contrast outline for lyrics */
  bright: boolean;
  /** highway panel fill top/bottom (rgba) */
  panel: [string, string];
}

export interface Rgb {
  r: number;
  g: number;
  b: number;
}
export interface Swatch extends Rgb {
  /** share of sampled pixels 0..1 */
  weight: number;
}

const KEYWORDS: Record<Exclude<BgStyle, "classic">, string[]> = {
  sunset: ["surf", "doo-wop", "doowop", "doo wop", "beach", "summer", "tropical", "reggae", "bossa", "latin", "motown", "soul", "funk", "disco", "yacht", "oldies", "sunshine", "60s", "50s", "ska", "calypso", "island", "rockabilly"],
  neon: ["edm", "electro", "house", "techno", "trance", "synth", "dubstep", "dance", "club", "hyperpop", "electronic", "drum and bass", "dnb", "future bass", "eurobeat", "eurodance", "rave", "big room", "hardstyle", "vaporwave", "synthwave", "synthpop", "chiptune", "8-bit", "cyberpunk", "k-pop", "kpop"],
  rock: ["rock", "metal", "punk", "grunge", "emo", "garage", "hardcore", "thrash", "djent", "stoner", "post-hardcore", "screamo", "nu metal", "blues rock"],
  aurora: ["ambient", "chill", "lo-fi", "lofi", "dream", "ethereal", "new age", "downtempo", "meditation", "atmospheric", "cinematic", "orchestral", "piano", "shoegaze", "post-rock", "space", "drone", "celestial", "lullaby"],
};

const BASE: Record<BgStyle, { accents: [string, string, string]; base: string; panel: [string, string]; bright: boolean }> = {
  classic: { accents: ["#FF3D8B", "#3DE0FF", "#B48CFF"], base: "#0E0B1F", panel: ["rgba(40,30,80,0.42)", "rgba(18,12,40,0.55)"], bright: false },
  sunset: { accents: ["#FF8A3D", "#FF3D8B", "#FFC53D"], base: "#1A0A24", panel: ["rgba(36,12,40,0.62)", "rgba(20,8,30,0.72)"], bright: true },
  neon: { accents: ["#FF2BD6", "#2BF5FF", "#8C5BFF"], base: "#07051A", panel: ["rgba(20,12,52,0.55)", "rgba(8,6,26,0.66)"], bright: false },
  rock: { accents: ["#FF3B2F", "#FF8A3D", "#FFD6A0"], base: "#0B0606", panel: ["rgba(36,14,14,0.55)", "rgba(14,6,6,0.68)"], bright: false },
  aurora: { accents: ["#4DFFB8", "#3DA8FF", "#B48CFF"], base: "#050C1A", panel: ["rgba(14,30,52,0.48)", "rgba(6,12,28,0.6)"], bright: false },
};

/** Pick a background style from free-form style tags ("surf-pop, doo-wop, male vocals"). */
export function styleFromTags(tags: string | undefined | null): BgStyle {
  const t = (tags ?? "").toLowerCase();
  if (!t.trim()) return "classic";
  const parts = t.split(/[,;/|]+/).map((s) => s.trim()).filter(Boolean);
  const score: Record<string, number> = { sunset: 0, neon: 0, rock: 0, aurora: 0 };
  parts.forEach((part, i) => {
    const w = i === 0 ? 1.5 : i < 3 ? 1.2 : 1; // the first tags describe the genre best
    for (const [style, kws] of Object.entries(KEYWORDS)) {
      for (const kw of kws) {
        // whole-word-ish match so "rock" doesn't hit "rockabilly" twice and "house" doesn't hit "household"
        const re = new RegExp(`(^|[^a-z])${kw.replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&")}([^a-z]|$)`);
        if (re.test(part)) score[style] += w;
      }
    }
  });
  // "pop rock" / "soft rock": rock still wins; "synth-pop" -> neon
  let best: BgStyle = "classic";
  let bs = 0;
  for (const s of ["neon", "rock", "sunset", "aurora"] as const) {
    if (score[s] > bs) {
      bs = score[s];
      best = s;
    }
  }
  return best;
}

// ---------------------------------------------------------------- colour helpers
export function hexToRgb(hex: string): Rgb {
  const h = hex.replace("#", "");
  const n = parseInt(h.length === 3 ? h.split("").map((c) => c + c).join("") : h, 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}
export function rgbToHex({ r, g, b }: Rgb): string {
  const c = (v: number) => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, "0");
  return `#${c(r)}${c(g)}${c(b)}`.toUpperCase();
}
export function rgbToHsl({ r, g, b }: Rgb): [number, number, number] {
  r /= 255;
  g /= 255;
  b /= 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
  const l = (mx + mn) / 2;
  if (mx === mn) return [0, 0, l];
  const d = mx - mn;
  const s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
  let h = mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  h /= 6;
  return [h * 360, s, l];
}
export function hslToRgb(h: number, s: number, l: number): Rgb {
  h = (((h % 360) + 360) % 360) / 360;
  if (s === 0) return { r: l * 255, g: l * 255, b: l * 255 };
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const f = (t: number) => {
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  return { r: f(h + 1 / 3) * 255, g: f(h) * 255, b: f(h - 1 / 3) * 255 };
}

/** Lloyd k-means over RGBA pixels (alpha < 128 skipped). Deterministic init (spread over luminance). */
export function kmeans(pixels: ArrayLike<number>, k = 5, iters = 10): Swatch[] {
  const pts: number[] = [];
  for (let i = 0; i + 3 < pixels.length; i += 4) {
    if (pixels[i + 3] < 128) continue;
    pts.push(pixels[i], pixels[i + 1], pixels[i + 2]);
  }
  const n = pts.length / 3;
  if (!n) return [];
  k = Math.min(k, n);
  // init: pixels sorted by luminance, take evenly spaced quantiles
  const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => lum(pts, a) - lum(pts, b));
  const cent = new Float64Array(k * 3);
  for (let c = 0; c < k; c++) {
    const p = order[Math.min(n - 1, Math.floor(((c + 0.5) / k) * n))];
    cent[c * 3] = pts[p * 3];
    cent[c * 3 + 1] = pts[p * 3 + 1];
    cent[c * 3 + 2] = pts[p * 3 + 2];
  }
  const assign = new Int32Array(n);
  const sum = new Float64Array(k * 3);
  const cnt = new Int32Array(k);
  for (let it = 0; it < iters; it++) {
    sum.fill(0);
    cnt.fill(0);
    let moved = 0;
    for (let i = 0; i < n; i++) {
      const r = pts[i * 3], g = pts[i * 3 + 1], b = pts[i * 3 + 2];
      let best = 0, bd = Infinity;
      for (let c = 0; c < k; c++) {
        const dr = r - cent[c * 3], dg = g - cent[c * 3 + 1], db = b - cent[c * 3 + 2];
        const d = dr * dr + dg * dg + db * db;
        if (d < bd) (bd = d), (best = c);
      }
      if (assign[i] !== best) moved++;
      assign[i] = best;
      sum[best * 3] += r;
      sum[best * 3 + 1] += g;
      sum[best * 3 + 2] += b;
      cnt[best]++;
    }
    for (let c = 0; c < k; c++) if (cnt[c]) for (let j = 0; j < 3; j++) cent[c * 3 + j] = sum[c * 3 + j] / cnt[c];
    if (it > 0 && moved === 0) break;
  }
  const out: Swatch[] = [];
  for (let c = 0; c < k; c++) if (cnt[c]) out.push({ r: cent[c * 3], g: cent[c * 3 + 1], b: cent[c * 3 + 2], weight: cnt[c] / n });
  return out.sort((a, b) => b.weight - a.weight);
}
function lum(p: number[], i: number) {
  return 0.299 * p[i * 3] + 0.587 * p[i * 3 + 1] + 0.114 * p[i * 3 + 2];
}

/** a cover colour made usable as a glowing accent on a dark stage */
function vivid(c: Rgb): string {
  const [h, s, l] = rgbToHsl(c);
  return rgbToHex(hslToRgb(h, Math.max(0.6, Math.min(1, s * 1.4)), Math.max(0.55, Math.min(0.68, l))));
}

/** hue distance in degrees */
const hueDist = (a: number, b: number) => {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
};

/**
 * Build the theme. `forceClassic` = setting "classic" (current look, no per-song colours).
 * Cover swatches tint the palette: the most colourful swatch becomes an accent (styled themes keep
 * their signature first colour and take the cover hue as the third), and the darkest swatch tints the base.
 */
export function deriveTheme(tags: string | undefined | null, cover: Swatch[] = [], forceClassic = false): Theme {
  const style: BgStyle = forceClassic ? "classic" : styleFromTags(tags);
  const b = BASE[style];
  const accents: [string, string, string] = [...b.accents];
  let base = b.base;
  if (!forceClassic && cover.length) {
    // colourfulness * presence
    const scored = cover
      .map((c) => {
        const [h, s, l] = rgbToHsl(c);
        return { c, h, s, l, score: s * (1 - Math.abs(l - 0.5) * 1.6) * Math.sqrt(c.weight) };
      })
      .filter((x) => x.s > 0.25 && x.l > 0.15 && x.l < 0.9)
      .sort((a, b) => b.score - a.score);
    if (scored.length) {
      const top = scored[0];
      if (style === "classic") {
        accents[0] = vivid(top.c);
        const second = scored.find((x) => hueDist(x.h, top.h) > 40);
        if (second) accents[1] = vivid(second.c);
      } else if (style !== "rock") {
        // keep the style's signature colours, cover hue as the tertiary glow (rock stays red)
        if (hueDist(top.h, rgbToHsl(hexToRgb(accents[0]))[0]) > 25) accents[2] = vivid(top.c);
      }
    }
    // base: style base nudged toward the cover's darkest swatch hue (kept very dark)
    const dark = [...cover].sort((a, b) => rgbToHsl(a)[2] - rgbToHsl(b)[2])[0];
    if (dark) {
      const [h, s] = rgbToHsl(dark);
      const [bh, bs, bl] = rgbToHsl(hexToRgb(base));
      if (s > 0.15) {
        const mixH = bh + (((h - bh + 540) % 360) - 180) * 0.35;
        base = rgbToHex(hslToRgb(mixH, Math.min(0.6, (bs + s) / 2), bl));
      }
    }
  }
  return { style, accents, base, bright: b.bright, panel: b.panel };
}

/** Browser: dominant colours of an image URL (downscaled to 48x48, k-means k=5). Empty on failure. */
export function coverColors(url: string, timeoutMs = 2500): Promise<Swatch[]> {
  return new Promise((resolve) => {
    if (typeof Image === "undefined" || !url) return resolve([]);
    const img = new Image();
    img.crossOrigin = "anonymous";
    const to = setTimeout(() => resolve([]), timeoutMs);
    img.onload = () => {
      clearTimeout(to);
      try {
        const S = 48;
        const c = document.createElement("canvas");
        c.width = c.height = S;
        const g = c.getContext("2d", { willReadFrequently: true })!;
        g.drawImage(img, 0, 0, S, S);
        resolve(kmeans(g.getImageData(0, 0, S, S).data, 5));
      } catch {
        resolve([]); // tainted canvas etc.
      }
    };
    img.onerror = () => {
      clearTimeout(to);
      resolve([]);
    };
    img.src = url;
  });
}

/**
 * Beat + loudness from the backing track's bass band energy (0..1 per frame).
 * level: energy relative to a slowly decaying peak (0..1). pulse: 1 on an onset, decays in ~0.2 s.
 */
export class BeatTracker {
  avg = 0;
  peak = 0.05;
  level = 0;
  pulse = 0;
  private last = -1e9;

  /** feed one frame; `e` = bass energy 0..1, `dt` seconds since last frame, `wallMs` monotonic ms */
  push(e: number, dt: number, wallMs: number): void {
    this.pulse *= Math.exp(-dt / 0.2);
    this.peak = Math.max(e, this.peak * Math.exp(-dt / 10), 0.05);
    this.avg += (e - this.avg) * (1 - Math.exp(-dt / 0.8));
    const rel = e / this.peak;
    this.level += (rel - this.level) * (1 - Math.exp(-dt / 0.25));
    // onset: clearly above the running average, at most ~4 per second
    if (e > this.avg * 1.18 + 0.025 && wallMs - this.last > 240) {
      this.last = wallMs;
      this.pulse = Math.min(1, 0.45 + ((e - this.avg) / this.peak) * 2);
    }
  }

  /** no audio this frame (paused / silent): let everything fade */
  idle(dt: number): void {
    this.pulse *= Math.exp(-dt / 0.2);
    this.level *= Math.exp(-dt / 0.6);
  }
}
