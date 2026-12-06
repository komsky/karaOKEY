/**
 * Animated per-song background (see theme.ts). Draws into its own low-resolution canvas (<= 960 px
 * wide, upscaled by CSS: soft backgrounds don't need 4K pixels), so its cost is independent of the
 * output resolution. `beat` (0..1 pulse) and `level` (0..1 loudness) come from the backing track's
 * analyser; effects stay subtle so the lyrics remain readable. Reduced motion: slow, no beat pulses.
 */
import type { Theme } from "./theme";
import { rgba } from "./gfx";

/** backing-store width per style (soft styles need few pixels) and redraw interval in frames */
const RES: Record<string, { maxW: number; every: number }> = {
  sunset: { maxW: 960, every: 1 },
  neon: { maxW: 960, every: 1 },
  rock: { maxW: 640, every: 1 },
  aurora: { maxW: 480, every: 3 },
};

export class ThemeBackground {
  readonly canvas: HTMLCanvasElement;
  private g: CanvasRenderingContext2D;
  private w = 0;
  private h = 0;
  private stars: { x: number; y: number; s: number; ph: number }[] = [];
  private frameNo = 0;
  private reduced: boolean;

  constructor(private theme: Theme, parent: HTMLElement, before?: Element | null) {
    this.canvas = document.createElement("canvas");
    this.canvas.className = "kst-themebg";
    parent.insertBefore(this.canvas, before ?? null);
    this.g = this.canvas.getContext("2d", { alpha: false })!;
    this.reduced = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
    let s = 12345;
    const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
    for (let i = 0; i < 90; i++) this.stars.push({ x: rnd(), y: rnd() * 0.6, s: 0.4 + rnd() * 1.2, ph: rnd() * 6.28 });
  }

  private strips = new Map<string, HTMLCanvasElement>();
  /** 1x64 vertical gradient: transparent -> colour (at 25%) -> transparent */
  private strip(col: string): HTMLCanvasElement {
    let c = this.strips.get(col);
    if (!c) {
      c = document.createElement("canvas");
      c.width = 1;
      c.height = 64;
      const x = c.getContext("2d")!;
      const gr = x.createLinearGradient(0, 0, 0, 64);
      gr.addColorStop(0, rgba(col, 0));
      gr.addColorStop(0.25, rgba(col, 1));
      gr.addColorStop(1, rgba(col, 0));
      x.fillStyle = gr;
      x.fillRect(0, 0, 1, 64);
      this.strips.set(col, c);
    }
    return c;
  }

  private layerC: HTMLCanvasElement | null = null;
  private maskC: HTMLCanvasElement | null = null;
  private layer(): HTMLCanvasElement {
    if (!this.layerC) this.layerC = document.createElement("canvas");
    if (this.layerC.width !== this.w || this.layerC.height !== this.h) {
      this.layerC.width = this.w;
      this.layerC.height = this.h;
    }
    return this.layerC;
  }
  /**
   * Alpha stripes (smooth, irregular) used as curtain rays over the aurora. Pre-rendered at the
   * layer's size (1.5x wide so it can drift) so the per-frame mask is an unscaled blit.
   */
  private rayMask(): HTMLCanvasElement {
    const W = Math.round(this.w * 1.5);
    if (!this.maskC || this.maskC.width !== W || this.maskC.height !== this.h) {
      const c = (this.maskC = document.createElement("canvas"));
      c.width = W;
      c.height = this.h;
      const x = c.getContext("2d")!;
      const img = x.createImageData(W, 1);
      for (let i = 0; i < W; i++) {
        const u = (i / W) * Math.PI * 2;
        const v = 0.5 + 0.22 * Math.sin(u * 35) + 0.16 * Math.sin(u * 61 + 1.3) + 0.12 * Math.sin(u * 11 + 0.4);
        img.data[i * 4 + 3] = Math.round(255 * Math.max(0.25, Math.min(1, v)));
      }
      for (let y = 0; y < this.h; y++) x.putImageData(img, 0, y);
    }
    return this.maskC;
  }

  /** gradients that only depend on the theme + canvas size (rebuilt on resize / theme change) */
  private grads = new Map<string, CanvasGradient>();
  private grad(key: string, make: () => CanvasGradient): CanvasGradient {
    let g = this.grads.get(key);
    if (!g) this.grads.set(key, (g = make()));
    return g;
  }

  setTheme(t: Theme) {
    this.theme = t;
    this.grads.clear();
    this.frameNo = 0;
    if (this.cssW) this.resize(this.cssW, this.cssH);
  }

  private cssW = 0;
  private cssH = 0;
  resize(W: number, H: number) {
    this.cssW = W;
    this.cssH = H;
    const maxW = RES[this.theme.style]?.maxW ?? 960;
    const k = Math.min(1, maxW / Math.max(1, W));
    const w = Math.max(64, Math.round(W * k));
    const h = Math.max(36, Math.round(H * k));
    if (w === this.w && h === this.h) return;
    this.w = this.canvas.width = w;
    this.h = this.canvas.height = h;
    this.grads.clear();
    this.frameNo = 0;
  }

  /** wall time in seconds, beat pulse 0..1, loudness 0..1 */
  draw(t: number, beat: number, level: number) {
    if (this.theme.style === "classic" || !this.w) return;
    const every = RES[this.theme.style]?.every ?? 1;
    // reduced motion: ~8 fps redraws of a slow scene, no beat flashes
    if (this.reduced) {
      if (this.frameNo++ % 8) return;
      t *= 0.15;
      beat = 0;
      level = 0.3;
    } else if (every > 1 && this.frameNo++ % every) return;
    const b = Math.max(0, Math.min(1, beat)) * 0.6; // keep pulses subtle
    switch (this.theme.style) {
      case "sunset":
        return this.sunset(t, b, level);
      case "neon":
        return this.neon(t, b, level);
      case "rock":
        return this.rock(t, b, level);
      case "aurora":
        return this.aurora(t, b, level);
    }
  }

  // ------------------------------------------------------------ sunset: warm sky, striped sun, waves
  private sunset(t: number, b: number, level: number) {
    const { g, w, h } = this;
    const [a0, a1, a2] = this.theme.accents;
    const hz = h * 0.5; // horizon (behind the highway, away from the lyrics)
    g.fillStyle = this.grad("sky", () => {
      const sky = g.createLinearGradient(0, 0, 0, hz);
      sky.addColorStop(0, this.theme.base);
      sky.addColorStop(0.4, "#5A1A5C");
      sky.addColorStop(0.78, rgba(a1, 1));
      sky.addColorStop(1, rgba(a0, 1));
      return sky;
    });
    g.fillRect(0, 0, w, hz + 1);
    // dim the sky a bit so the highway stays the focus
    g.fillStyle = "rgba(14,4,24,0.25)";
    g.fillRect(0, 0, w, hz + 1);
    // sun with retro stripes
    const cx = w * 0.5, R = h * 0.22;
    const glow = g.createRadialGradient(cx, hz, R * 0.4, cx, hz, R * 2.6);
    glow.addColorStop(0, rgba(a2, 0.5 + b * 0.25));
    glow.addColorStop(1, rgba(a2, 0));
    g.fillStyle = glow;
    g.fillRect(0, 0, w, hz);
    g.save();
    g.beginPath();
    g.arc(cx, hz, R * (1 + b * 0.03), Math.PI, 0);
    g.closePath();
    g.clip();
    g.fillStyle = this.grad("sun", () => {
      const sg = g.createLinearGradient(0, hz - R, 0, hz);
      sg.addColorStop(0, "#FFE08A");
      sg.addColorStop(1, rgba(a0, 1));
      return sg;
    });
    g.beginPath();
    g.arc(cx, hz, R * (1 + b * 0.03), Math.PI, 0);
    g.fill();
    // stripes cut into the lower half of the sun, drifting down
    g.fillStyle = "#3A1044";
    const n = 6;
    for (let i = 0; i < n; i++) {
      const f = (i + ((t * 0.12) % 1)) / n;
      const y = hz - R * 0.55 + f * R * 0.55;
      g.globalAlpha = 0.85;
      g.fillRect(cx - R * 1.05, y, R * 2.1, Math.max(1, f * R * 0.09));
    }
    g.globalAlpha = 1;
    g.restore();
    // sea
    g.fillStyle = this.grad("sea", () => {
      const sea = g.createLinearGradient(0, hz, 0, h);
      sea.addColorStop(0, "#3A1040");
      sea.addColorStop(0.35, "#1E0A2C");
      sea.addColorStop(1, this.theme.base);
      return sea;
    });
    g.fillRect(0, hz, w, h - hz);
    // sun reflection: shimmering dashes
    g.globalCompositeOperation = "lighter";
    for (let i = 0; i < 14; i++) {
      const f = i / 14;
      const y = hz + 2 + f * f * (h - hz) * 0.55;
      const len = R * (1.1 - f * 0.8) * (0.7 + 0.3 * Math.sin(t * 1.7 + i * 1.3));
      g.fillStyle = rgba(a2, 0.32 * (1 - f));
      g.fillRect(cx - len / 2 + Math.sin(t * 0.9 + i) * R * 0.08, y, len, Math.max(1, 1 + f * 2));
    }
    // waves: rows of sine lines, larger toward the viewer
    g.lineWidth = 1.2;
    const rows = 9;
    for (let r = 0; r < rows; r++) {
      const f = (r + 1) / rows;
      const y0 = hz + f * f * (h - hz) * 0.98;
      const amp = 1 + f * h * 0.012 * (1 + level * 0.5);
      const k = (Math.PI * 2) / (w * (0.12 + f * 0.25));
      const sp = t * (0.5 + f * 0.6) * (r % 2 ? 1 : -1);
      g.strokeStyle = rgba(r % 3 === 0 ? a2 : a0, (0.1 + 0.16 * f) * (0.8 + b * 0.6));
      g.beginPath();
      for (let x = 0; x <= w; x += 8) {
        const y = y0 + Math.sin(x * k + sp) * amp + Math.sin(x * k * 2.3 - sp * 1.4) * amp * 0.35;
        if (x === 0) g.moveTo(x, y);
        else g.lineTo(x, y);
      }
      g.stroke();
    }
    g.globalCompositeOperation = "source-over";
  }

  // ------------------------------------------------------------ neon: synth grid floor pulsing on beats
  private neon(t: number, b: number, level: number) {
    const { g, w, h } = this;
    const [a0, a1, a2] = this.theme.accents;
    const hz = h * 0.46;
    g.fillStyle = this.theme.base;
    g.fillRect(0, 0, w, h);
    const sky = g.createLinearGradient(0, 0, 0, hz);
    sky.addColorStop(0, rgba(this.theme.base, 1));
    sky.addColorStop(1, rgba(a2, 0.38 + b * 0.25));
    g.fillStyle = sky;
    g.fillRect(0, 0, w, hz);
    // horizon glow line
    const hg = g.createLinearGradient(0, hz - h * 0.06, 0, hz + h * 0.06);
    hg.addColorStop(0, rgba(a0, 0));
    hg.addColorStop(0.5, rgba(a0, 0.55 + b * 0.35));
    hg.addColorStop(1, rgba(a0, 0));
    g.fillStyle = hg;
    g.fillRect(0, hz - h * 0.06, w, h * 0.12);
    // floor
    g.fillStyle = this.grad("floor", () => {
      const floor = g.createLinearGradient(0, hz, 0, h);
      floor.addColorStop(0, rgba(a2, 0.12));
      floor.addColorStop(1, rgba(this.theme.base, 1));
      return floor;
    });
    g.fillRect(0, hz, w, h - hz);
    g.globalCompositeOperation = "lighter";
    const cx = w / 2;
    const alpha = 0.16 + b * 0.3 + level * 0.08;
    // converging verticals
    g.strokeStyle = rgba(a1, alpha);
    g.lineWidth = 1;
    g.beginPath();
    for (let i = -14; i <= 14; i++) {
      const xb = cx + i * w * 0.11;
      g.moveTo(cx + i * w * 0.008, hz);
      g.lineTo(xb, h);
    }
    g.stroke();
    // horizontals scrolling toward the viewer (perspective: y = hz + D / z)
    const D = (h - hz) * 0.9;
    const speed = 0.9 + level * 0.6;
    const ph = (t * speed) % 1;
    g.strokeStyle = rgba(a0, alpha * 1.25);
    g.lineWidth = 1.2;
    g.beginPath();
    for (let i = 0; i < 16; i++) {
      const z = 16 - i - ph; // 16 .. 0
      if (z < 0.9) continue;
      const y = hz + D / z;
      if (y > h) continue;
      g.moveTo(0, y);
      g.lineTo(w, y);
    }
    g.stroke();
    // a few stars above the horizon
    for (const s of this.stars) {
      const a = 0.25 + 0.25 * Math.sin(t * 1.5 + s.ph);
      g.fillStyle = rgba(a1, a * 0.6);
      g.fillRect(s.x * w, s.y * hz * 0.9, s.s, s.s);
    }
    g.globalCompositeOperation = "source-over";
    this.lyricBand(0.5);
  }

  /** darken the lyrics area (bottom ~35%) so text stays crisp over busy backgrounds */
  private lyricBand(a: number) {
    const { g, w, h } = this;
    const y = h * 0.6;
    // `a` is fixed per style, and the cache is cleared on theme change
    g.fillStyle = this.grad("band", () => {
      const band = g.createLinearGradient(0, y, 0, h);
      band.addColorStop(0, "rgba(0,0,0,0)");
      band.addColorStop(0.3, rgba("#000000", a * 0.8));
      band.addColorStop(1, rgba("#000000", a));
      return band;
    });
    g.fillRect(0, y, w, h - y);
  }

  // ------------------------------------------------------------ rock: dark stage, sweeping red lights
  private rock(t: number, b: number, level: number) {
    const { g, w, h } = this;
    const [a0, a1, a2] = this.theme.accents;
    g.fillStyle = this.theme.base;
    g.fillRect(0, 0, w, h);
    const haze = g.createLinearGradient(0, h * 0.4, 0, h);
    haze.addColorStop(0, rgba(a0, 0));
    haze.addColorStop(1, rgba(a0, 0.16 + level * 0.08));
    g.fillStyle = haze;
    g.fillRect(0, 0, w, h);
    g.globalCompositeOperation = "lighter";
    const cones = 5;
    for (let i = 0; i < cones; i++) {
      const x = w * (0.08 + (i * 0.84) / (cones - 1));
      const ang = Math.sin(t * (0.25 + i * 0.04) + i * 1.9) * 0.38 + (i - (cones - 1) / 2) * -0.06;
      const len = h * 1.25;
      const spread = 0.16 + 0.04 * Math.sin(t * 0.7 + i);
      const col = i % 2 ? a1 : a0;
      const ex = x + Math.sin(ang) * len, ey = Math.cos(ang) * len;
      const grad = g.createLinearGradient(x, 0, ex, ey);
      const strength = 0.2 + b * 0.32 + level * 0.06;
      grad.addColorStop(0, rgba(col, strength));
      grad.addColorStop(0.6, rgba(col, strength * 0.3));
      grad.addColorStop(1, rgba(col, 0));
      g.fillStyle = grad;
      g.beginPath();
      g.moveTo(x, -4);
      g.lineTo(x + Math.sin(ang - spread) * len, Math.cos(ang - spread) * len);
      g.lineTo(x + Math.sin(ang + spread) * len, Math.cos(ang + spread) * len);
      g.closePath();
      g.fill();
      // lamp
      const lg = g.createRadialGradient(x, 0, 0, x, 0, h * 0.08);
      lg.addColorStop(0, rgba(a2, 0.6 + b * 0.3));
      lg.addColorStop(1, rgba(a2, 0));
      g.fillStyle = lg;
      g.fillRect(x - h * 0.08, 0, h * 0.16, h * 0.08);
    }
    g.globalCompositeOperation = "source-over";
    this.lyricBand(0.45);
  }

  // ------------------------------------------------------------ aurora: slow light curtains + stars
  private aurora(t: number, b: number, level: number) {
    const { g, w, h } = this;
    const [a0, a1, a2] = this.theme.accents;
    g.fillStyle = this.grad("night", () => {
      const bg = g.createLinearGradient(0, 0, 0, h);
      bg.addColorStop(0, "#02040C");
      bg.addColorStop(1, this.theme.base);
      return bg;
    });
    g.fillRect(0, 0, w, h);
    for (const s of this.stars) {
      const a = 0.3 + 0.3 * Math.sin(t * 0.8 + s.ph);
      g.fillStyle = rgba("#DCEBFF", a * 0.7);
      g.fillRect(s.x * w, s.y * h, s.s, s.s);
    }
    // ribbons go to an offscreen layer, get a vertical-ray mask, then glow onto the sky
    const L = this.layer();
    const lg = L.getContext("2d")!;
    lg.globalCompositeOperation = "source-over";
    lg.clearRect(0, 0, w, h);
    lg.globalCompositeOperation = "lighter";
    for (let r = 0; r < 3; r++) {
      const col = r === 0 ? a0 : r === 1 ? a1 : a2;
      const y0 = h * (0.1 + r * 0.09);
      const H = h * (0.3 - r * 0.04);
      const k = (Math.PI * 2) / (w * (1.1 + r * 0.4));
      const sp = t * (0.06 + r * 0.03);
      const strength = (0.42 - r * 0.08) * (1 + b * 0.35 + level * 0.15);
      const top = (x: number) => y0 + Math.sin(x * k + sp * 5 + r) * h * 0.06 + Math.sin(x * k * 2.3 - sp * 7) * h * 0.02;
      const gr = lg.createLinearGradient(0, y0 - h * 0.06, 0, y0 + H + h * 0.06);
      gr.addColorStop(0, rgba(col, 0));
      gr.addColorStop(0.22, rgba(col, Math.min(1, strength)));
      gr.addColorStop(1, rgba(col, 0));
      lg.fillStyle = gr;
      lg.beginPath();
      const STEP = 16;
      lg.moveTo(0, top(0));
      for (let x = STEP; x <= w + STEP; x += STEP) lg.lineTo(x, top(x));
      for (let x = w + STEP; x >= 0; x -= STEP) lg.lineTo(x, top(x) + H * (0.85 + 0.15 * Math.sin(x * k * 4 + t * 0.3)));
      lg.closePath();
      lg.fill();
    }
    // rays: keep only the stripes of a slowly drifting mask
    lg.globalCompositeOperation = "destination-in";
    const M = this.rayMask();
    const off = Math.round((t * 6) % (w * 0.5));
    lg.drawImage(M, -off, 0);
    lg.globalCompositeOperation = "source-over";
    g.globalCompositeOperation = "lighter";
    g.drawImage(L, 0, 0);
    g.globalCompositeOperation = "source-over";
    this.lyricBand(0.25);
  }
}
