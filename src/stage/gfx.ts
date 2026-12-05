/** Small Canvas2D helpers: colors, pre-rendered glow sprites (no per-frame shadowBlur). */

export function hexToRgb(hex: string): [number, number, number] {
  let h = hex.trim().replace("#", "");
  if (h.length === 3) h = h.split("").map((c) => c + c).join("");
  const n = parseInt(h.slice(0, 6), 16);
  if (!Number.isFinite(n)) return [255, 255, 255];
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
export function rgba(hex: string, a: number): string {
  const [r, g, b] = hexToRgb(hex);
  return `rgba(${r},${g},${b},${a})`;
}
export function mix(hex: string, to: string, t: number): string {
  const a = hexToRgb(hex);
  const b = hexToRgb(to);
  const c = a.map((v, i) => Math.round(v + (b[i] - v) * t));
  return `rgb(${c[0]},${c[1]},${c[2]})`;
}

function makeCanvas(w: number, h: number): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.ceil(w));
  c.height = Math.max(1, Math.ceil(h));
  return c;
}

/**
 * Capsule sprite (solid capsule of height h + soft glow of radius `blur`) drawn 3-slice so it can be
 * stretched to any width without distorting the caps. Sizes are CSS px; `scale` = devicePixelRatio.
 */
export class CapsuleSprite {
  readonly img: HTMLCanvasElement;
  readonly capW: number; // CSS px of a cap incl. glow
  constructor(
    readonly color: string,
    readonly h: number,
    readonly blur: number,
    readonly scale: number,
    core: string | null = null,
    readonly solid = true,
  ) {
    this.capW = blur + h / 2;
    const w = this.capW * 2 + 4;
    const H = h + blur * 2;
    this.img = makeCanvas(w * scale, H * scale);
    const g = this.img.getContext("2d")!;
    g.scale(scale, scale);
    g.shadowColor = color;
    g.shadowBlur = blur * 0.9;
    g.fillStyle = color;
    // draw twice for a stronger glow
    for (let i = 0; i < (solid ? 2 : 1); i++) {
      g.beginPath();
      g.roundRect(blur, blur, w - blur * 2, h, h / 2);
      g.fill();
    }
    g.shadowBlur = 0;
    if (!solid) {
      // glow only: knock out the core
      g.globalCompositeOperation = "destination-out";
      g.beginPath();
      g.roundRect(blur, blur, w - blur * 2, h, h / 2);
      g.fill();
      g.globalCompositeOperation = "source-over";
    } else if (core) {
      // glossy highlight
      const grd = g.createLinearGradient(0, blur, 0, blur + h);
      grd.addColorStop(0, core);
      grd.addColorStop(0.45, "rgba(255,255,255,0)");
      g.fillStyle = grd;
      g.beginPath();
      g.roundRect(blur + 1, blur + 1, w - blur * 2 - 2, h * 0.6, h / 2);
      g.fill();
    }
  }
  /** draw capsule spanning x0..x1 (CSS px) centered vertically on cy */
  draw(ctx: CanvasRenderingContext2D, x0: number, x1: number, cy: number) {
    const { capW, blur, h, scale, img } = this;
    const bw = Math.max(x1 - x0, 0.5);
    const top = cy - h / 2 - blur;
    const H = h + blur * 2;
    const sCap = capW * scale;
    if (bw < h) {
      // too short: squeeze the two caps
      const half = bw / 2;
      const dw = blur + half;
      ctx.drawImage(img, 0, 0, sCap, img.height, x0 - blur, top, dw, H);
      ctx.drawImage(img, img.width - sCap, 0, sCap, img.height, x0 + half, top, dw, H);
      return;
    }
    ctx.drawImage(img, 0, 0, sCap, img.height, x0 - blur, top, capW, H);
    ctx.drawImage(img, sCap, 0, 2 * scale, img.height, x0 - blur + capW, top, bw - h, H);
    ctx.drawImage(img, img.width - sCap, 0, sCap, img.height, x1 - h / 2, top, capW, H);
  }
}

/** radial soft dot sprite */
export function makeDot(color: string, r: number, scale: number, hard = 0.15): HTMLCanvasElement {
  const c = makeCanvas(r * 2 * scale, r * 2 * scale);
  const g = c.getContext("2d")!;
  const R = r * scale;
  const grd = g.createRadialGradient(R, R, 0, R, R, R);
  grd.addColorStop(0, "rgba(255,255,255,1)");
  grd.addColorStop(hard, color);
  grd.addColorStop(0.45, rgba(colorToHex(color), 0.35));
  grd.addColorStop(1, rgba(colorToHex(color), 0));
  g.fillStyle = grd;
  g.fillRect(0, 0, c.width, c.height);
  return c;
}

/** 4-point star sparkle */
export function makeSparkle(color: string, r: number, scale: number): HTMLCanvasElement {
  const c = makeCanvas(r * 2 * scale, r * 2 * scale);
  const g = c.getContext("2d")!;
  g.scale(scale, scale);
  g.translate(r, r);
  const glow = g.createRadialGradient(0, 0, 0, 0, 0, r);
  glow.addColorStop(0, rgba(colorToHex(color), 0.7));
  glow.addColorStop(1, rgba(colorToHex(color), 0));
  g.fillStyle = glow;
  g.fillRect(-r, -r, r * 2, r * 2);
  g.fillStyle = "#fff";
  g.beginPath();
  const a = r * 0.95;
  const b = r * 0.12;
  g.moveTo(0, -a);
  g.quadraticCurveTo(b, -b, a, 0);
  g.quadraticCurveTo(b, b, 0, a);
  g.quadraticCurveTo(-b, b, -a, 0);
  g.quadraticCurveTo(-b, -b, 0, -a);
  g.fill();
  return c;
}

function colorToHex(c: string): string {
  if (c.startsWith("#")) return c;
  const m = c.match(/\d+/g);
  if (!m) return "#ffffff";
  return "#" + m.slice(0, 3).map((v) => (+v).toString(16).padStart(2, "0")).join("");
}
