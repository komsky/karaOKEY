/**
 * Canvas2D renderer + hit testing for the editor timeline (piano roll, chips, waveform, ruler).
 * Stateless: everything comes in through DrawData; called from the editor's own rAF loop.
 */
import type { Line, Note, Song } from "../chart/types";
import { isUncertain, linesOf, refKey, type NoteRef } from "./model";
import type { Peaks } from "./waveform";
import { t as tr } from "../i18n";

export const C = {
  stage: "#0E0B1F",
  deep: "#08061A",
  panel: "#1A1533",
  line: "#2E2752",
  ink: "#F3F0FF",
  mute: "#A9A2C6",
  p1: "#FF3D8B",
  p2: "#3DE0FF",
  gold: "#FFC53D",
  amber: "#FFA53D",
  violet: "#8B5CFF",
  ok: "#7CF0A9",
};

export const FONT_UI = '"Inter", system-ui, sans-serif';
export const FONT_DISPLAY = '"Space Grotesk", "Inter", system-ui, sans-serif';

export interface View {
  /** left edge time (s) */
  t0: number;
  /** pixels per second (CSS px) */
  pps: number;
}

export interface Layout {
  w: number;
  h: number;
  gutter: number;
  /** song overview strip at the very top */
  miniH: number;
  /** ruler band (time labels + line handle strip), from miniH to rollTop */
  rulerTop: number;
  rulerH: number;
  /** line handle strip inside the ruler (bottom part) */
  stripTop: number;
  stripH: number;
  rollTop: number;
  rollH: number;
  chipsTop: number;
  chipsH: number;
  waveTop: number;
  waveH: number;
  pitchLo: number;
  pitchHi: number;
  rowH: number;
}

export function computeLayout(w: number, h: number, rem: number, pitchLo: number, pitchHi: number): Layout {
  const gutter = Math.round(3.6 * rem);
  const miniH = Math.round(2.4 * rem);
  const rulerH = Math.round(2.9 * rem);
  const stripH = Math.round(1.05 * rem);
  const chipsH = Math.round(2.6 * rem);
  const waveH = Math.round(Math.max(4.5 * rem, h * 0.17));
  const rollTop = miniH + rulerH;
  const rollH = Math.max(40, h - rollTop - chipsH - waveH);
  const rowH = rollH / (pitchHi - pitchLo + 1);
  return {
    w,
    h,
    gutter,
    miniH,
    rulerTop: miniH,
    rulerH,
    stripTop: rollTop - stripH,
    stripH,
    rollTop,
    rollH,
    chipsTop: rollTop + rollH,
    chipsH,
    waveTop: rollTop + rollH + chipsH,
    waveH,
    pitchLo,
    pitchHi,
    rowH,
  };
}

export const tx = (v: View, L: Layout, t: number) => L.gutter + (t - v.t0) * v.pps;
export const xt = (v: View, L: Layout, x: number) => v.t0 + (x - L.gutter) / v.pps;
export const py = (L: Layout, p: number) => L.rollTop + (L.pitchHi - p) * L.rowH;
export const yp = (L: Layout, y: number) => L.pitchHi - (y - L.rollTop) / L.rowH;

/** Pitch window for a track: note range padded, at least 18 semitones. */
export function pitchRange(song: Song, track: number): [number, number] {
  let lo = Infinity;
  let hi = -Infinity;
  for (const l of linesOf(song, track))
    for (const n of l.notes) {
      lo = Math.min(lo, n.pitch);
      hi = Math.max(hi, n.pitch);
    }
  if (!Number.isFinite(lo)) return [52, 76];
  lo -= 3;
  hi += 3;
  while (hi - lo < 15) {
    lo--;
    hi++;
  }
  return [Math.floor(lo), Math.ceil(hi)];
}

/** Spectrogram ready for drawing: column tiles (canvases) on the MIDI grid of spectrogram.ts. */
export interface SpectroView {
  hop: number;
  cols: number;
  rows: number;
  /** MIDI of row 0 and rows per semitone */
  hi: number;
  perSemi: number;
  tileW: number;
  tiles: CanvasImageSource[];
  /** 0..1 while the worker is still computing */
  progress: number;
}

export interface DrawData {
  song: Song;
  track: number;
  /** the other duet track, drawn dimmed behind the edited one */
  other: number | null;
  sel: Set<string>;
  view: View;
  layout: Layout;
  rem: number;
  now: number;
  playing: boolean;
  peaks: Peaks | null;
  onsets: number[];
  snap: boolean;
  /** reference pitch, MIDI per hop, NaN = unvoiced */
  f0: { hop: number; midi: Float32Array } | null;
  spectro: SpectroView | null;
  showSpectro: boolean;
  loop: { start: number; end: number } | null;
  box: { x0: number; y0: number; x1: number; y1: number } | null;
  focusLine: number;
  tapMode: boolean;
  /** time of the in-progress tap (Space held), if any */
  tapDown: number | null;
  hoverKey: string | null;
  hoverHandle: { line: number; part: "start" | "end" | "body" } | null;
  /** line being dragged by its handle (drawn highlighted) */
  dragLine: number | null;
  /** where the dragged line was before the drag + live readout */
  dragGhost?: { start: number; end: number; label: string } | null;
  /** note under review (pulsing ring) */
  reviewKey: string | null;
  duration: number;
}

const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
const BLACK = new Set([1, 3, 6, 8, 10]);
export function noteName(m: number): string {
  const r = Math.round(m);
  return NOTE_NAMES[((r % 12) + 12) % 12] + (Math.floor(r / 12) - 1);
}

function rr(ctx: CanvasRenderingContext2D | Path2D, x: number, y: number, w: number, h: number, r: number) {
  const rad = Math.max(0, Math.min(r, w / 2, h / 2));
  if (ctx instanceof Path2D) ctx.moveTo(x + rad, y);
  else {
    ctx.beginPath();
    ctx.moveTo(x + rad, y);
  }
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}

export function fmtTime(t: number, decimals = 1): string {
  const f = Math.pow(10, decimals);
  const s = Math.round(Math.max(0, t) * f) / f;
  const m = Math.floor(s / 60);
  const r = s - m * 60;
  const rs = r.toFixed(decimals);
  return `${m}:${r < 10 ? "0" : ""}${rs}`;
}

/** Colour of a singer track (P1 magenta, P2 cyan). */
export function trackColor(track: number): string {
  return track % 2 === 1 ? C.p2 : C.p1;
}

function noteFill(n: Note, track: number): string {
  switch (n.kind) {
    case "golden":
      return C.gold;
    case "rap":
      return C.violet;
    case "rapGolden":
      return C.violet;
    case "freestyle":
      return "rgba(169,162,198,0.22)";
    default:
      return trackColor(track);
  }
}

/* ------------------------------------------------------------------ minimap */

const miniCache = new WeakMap<Song, { key: string; canvas: HTMLCanvasElement | OffscreenCanvas }>();

function makeCanvas(w: number, h: number): HTMLCanvasElement | OffscreenCanvas {
  if (typeof OffscreenCanvas !== "undefined") return new OffscreenCanvas(w, h);
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  return c;
}

/** x of time t on the minimap */
export const miniX = (L: Layout, duration: number, t: number) => L.gutter + (t / Math.max(1, duration)) * (L.w - L.gutter);
export const miniT = (L: Layout, duration: number, x: number) => ((x - L.gutter) / (L.w - L.gutter)) * Math.max(1, duration);

/** Static minimap content (all tracks' notes + vocal envelope), cached per song object and size. */
function miniImage(d: DrawData, dpr: number): CanvasImageSource {
  const L = d.layout;
  const w = Math.max(1, Math.round((L.w - L.gutter) * dpr));
  const h = Math.max(1, Math.round(L.miniH * dpr));
  const key = `${w}x${h}:${d.duration.toFixed(2)}:${d.peaks ? 1 : 0}`;
  const hit = miniCache.get(d.song);
  if (hit && hit.key === key) return hit.canvas;
  const cv = makeCanvas(w, h);
  const g = cv.getContext("2d") as CanvasRenderingContext2D | null;
  if (!g) return cv;
  const X = (t: number) => (t / Math.max(1, d.duration)) * w;
  if (d.peaks) {
    const { hop, rms } = d.peaks;
    g.fillStyle = "rgba(61,224,255,0.22)";
    const per = Math.max(1, Math.floor(rms.length / w));
    for (let x = 0; x < w; x++) {
      const i0 = Math.floor((x / w) * d.duration / hop);
      let m = 0;
      for (let i = i0; i < Math.min(rms.length, i0 + per); i++) m = Math.max(m, rms[i]);
      const bh = m * h * 0.9;
      g.fillRect(x, h - bh, 1, bh);
    }
  }
  let lo = Infinity;
  let hi = -Infinity;
  for (const t of d.song.tracks) for (const l of t.lines) for (const n of l.notes) {
    lo = Math.min(lo, n.pitch);
    hi = Math.max(hi, n.pitch);
  }
  if (Number.isFinite(lo)) {
    lo -= 2;
    hi += 2;
    const rowH = (h * 0.86) / (hi - lo + 1);
    const bh = Math.max(1.5 * dpr, rowH);
    d.song.tracks.forEach((t, ti) => {
      g.fillStyle = trackColor(ti);
      g.globalAlpha = ti === d.track ? 0.95 : 0.55;
      for (const l of t.lines)
        for (const n of l.notes) g.fillRect(X(n.start), h * 0.07 + (hi - n.pitch) * rowH, Math.max(1, X(n.duration)), bh);
    });
    g.globalAlpha = 1;
    g.fillStyle = C.amber;
    for (const l of linesOf(d.song, d.track)) for (const n of l.notes) if (isUncertain(n)) g.fillRect(X(n.start), h - 3 * dpr, Math.max(2, X(n.duration)), 3 * dpr);
  }
  miniCache.set(d.song, { key, canvas: cv });
  return cv;
}

function drawMinimap(ctx: CanvasRenderingContext2D, d: DrawData): void {
  const L = d.layout;
  const dpr = ctx.getTransform().a || 1;
  ctx.fillStyle = "#07051A";
  ctx.fillRect(0, 0, L.w, L.miniH);
  ctx.drawImage(miniImage(d, dpr), L.gutter, 0, L.w - L.gutter, L.miniH);
  // sections / line starts as faint ticks would clutter; viewport + playhead only
  const v = d.view;
  const x0 = miniX(L, d.duration, v.t0);
  const x1 = miniX(L, d.duration, xt(v, L, L.w));
  ctx.fillStyle = "rgba(255,255,255,0.10)";
  ctx.fillRect(x0, 1, Math.max(3, x1 - x0), L.miniH - 2);
  ctx.strokeStyle = "rgba(243,240,255,0.85)";
  ctx.lineWidth = 1.5;
  ctx.strokeRect(x0 + 0.5, 1.5, Math.max(3, x1 - x0) - 1, L.miniH - 3);
  const px = miniX(L, d.duration, d.now);
  ctx.fillStyle = "#FFFFFF";
  ctx.fillRect(Math.round(px), 0, 1.5, L.miniH);
  ctx.fillStyle = C.line;
  ctx.fillRect(0, L.miniH - 1, L.w, 1);
  ctx.fillStyle = "#0B0920";
  ctx.fillRect(0, 0, L.gutter, L.miniH - 1);
  ctx.font = `700 ${Math.round(d.rem * 0.6)}px ${FONT_UI}`;
  ctx.fillStyle = C.mute;
  ctx.textBaseline = "middle";
  ctx.fillText("MAP", d.rem * 0.45, L.miniH / 2);
}

/* ------------------------------------------------------------------ spectrogram */

function drawSpectro(ctx: CanvasRenderingContext2D, d: DrawData, tStart: number, tEnd: number): void {
  const sp = d.spectro!;
  const L = d.layout;
  const v = d.view;
  // pitch p is drawn centred in its row: y(p) = py(p) + rowH/2  <->  spectrogram row (hi - p) * perSemi
  const pTop = L.pitchHi + 0.5;
  const pBot = L.pitchLo - 0.5;
  const sy0 = (sp.hi - pTop) * sp.perSemi;
  const sy1 = (sp.hi - pBot) * sp.perSemi;
  const c0 = Math.max(0, Math.floor(tStart / sp.hop));
  const c1 = Math.min(sp.cols, Math.ceil(tEnd / sp.hop) + 1);
  ctx.save();
  ctx.imageSmoothingEnabled = true;
  ctx.globalAlpha = 0.9;
  for (let ti = Math.floor(c0 / sp.tileW); ti * sp.tileW < c1 && ti < sp.tiles.length; ti++) {
    const a = Math.max(c0, ti * sp.tileW);
    const b = Math.min(c1, (ti + 1) * sp.tileW);
    if (b <= a) continue;
    // a column c covers [c*hop - hop/2, c*hop + hop/2]
    const x0 = tx(v, L, a * sp.hop - sp.hop / 2);
    const x1 = tx(v, L, b * sp.hop - sp.hop / 2);
    ctx.drawImage(sp.tiles[ti], a - ti * sp.tileW, sy0, b - a, sy1 - sy0, x0, L.rollTop, x1 - x0, L.rollH);
  }
  ctx.restore();
  if (sp.progress < 1) {
    ctx.fillStyle = C.mute;
    ctx.font = `600 ${Math.round(d.rem * 0.75)}px ${FONT_UI}`;
    ctx.textBaseline = "top";
    ctx.fillText(`Spectrogram ${Math.round(sp.progress * 100)}%…`, L.gutter + d.rem * 0.6, L.rollTop + d.rem * 0.5);
  }
}

/* ------------------------------------------------------------------ main draw */

export function drawEditor(ctx: CanvasRenderingContext2D, d: DrawData): void {
  const { layout: L, view: v, rem } = d;
  const lines = linesOf(d.song, d.track);
  const tStart = v.t0;
  const tEnd = xt(v, L, L.w);
  const col = trackColor(d.track);
  ctx.save();
  ctx.fillStyle = C.stage;
  ctx.fillRect(0, 0, L.w, L.h);

  /* ---- piano roll background */
  const spec = d.showSpectro && d.spectro;
  for (let p = L.pitchLo; p <= L.pitchHi; p++) {
    const y = py(L, p);
    const pc = ((p % 12) + 12) % 12;
    ctx.fillStyle = spec ? (BLACK.has(pc) ? "#09071A" : "#0C0920") : BLACK.has(pc) ? "#110C26" : "#151030";
    ctx.fillRect(L.gutter, y, L.w - L.gutter, Math.ceil(L.rowH));
    if (pc === 0) {
      ctx.fillStyle = "rgba(255,255,255,0.07)";
      ctx.fillRect(L.gutter, y + L.rowH - 1, L.w - L.gutter, 1);
    }
  }

  ctx.save();
  ctx.beginPath();
  ctx.rect(L.gutter, 0, L.w - L.gutter, L.h);
  ctx.clip();

  /* ---- spectrogram */
  if (spec) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(L.gutter, L.rollTop, L.w - L.gutter, L.rollH);
    ctx.clip();
    drawSpectro(ctx, d, tStart, tEnd);
    ctx.restore();
  }

  /* ---- line bands */
  lines.forEach((l, i) => {
    if (l.end < tStart - 1 || l.start > tEnd + 1) return;
    const x0 = tx(v, L, l.start);
    const x1 = tx(v, L, l.end);
    if (i === d.focusLine) {
      ctx.fillStyle = "rgba(255,255,255,0.035)";
      ctx.fillRect(x0, L.rollTop, x1 - x0, L.rollH + L.chipsH + L.waveH);
    }
    ctx.fillStyle = i === d.focusLine ? (d.track % 2 ? "rgba(61,224,255,0.55)" : "rgba(255,61,139,0.55)") : "rgba(255,255,255,0.10)";
    ctx.fillRect(Math.round(x0) - 1, L.rollTop, 1, L.rollH + L.chipsH + L.waveH);
  });

  /* ---- loop region */
  if (d.loop) {
    const x0 = tx(v, L, d.loop.start);
    const x1 = tx(v, L, d.loop.end);
    ctx.fillStyle = "rgba(61,224,255,0.07)";
    ctx.fillRect(x0, L.rollTop, x1 - x0, L.h - L.rollTop);
  }

  /* ---- reference pitch curve (behind the notes: soft band + thin line) */
  if (d.f0) {
    const { hop, midi } = d.f0;
    const i0 = Math.max(0, Math.floor(tStart / hop));
    const i1 = Math.min(midi.length - 1, Math.ceil(tEnd / hop));
    const stride = Math.max(1, Math.floor(1 / (hop * v.pps)));
    const path = new Path2D();
    let pen = false;
    let lastM = NaN;
    for (let i = i0; i <= i1; i += stride) {
      const m = midi[i];
      if (!Number.isFinite(m) || m < L.pitchLo - 6 || m > L.pitchHi + 6) {
        pen = false;
        lastM = NaN;
        continue;
      }
      const x = tx(v, L, i * hop);
      const y = py(L, m) + L.rowH / 2;
      if (pen && Math.abs(m - lastM) < 3) path.lineTo(x, y);
      else path.moveTo(x, y);
      pen = true;
      lastM = m;
    }
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    if (!spec) {
      ctx.strokeStyle = "rgba(61,224,255,0.10)";
      ctx.lineWidth = Math.max(6, L.rowH * 0.9);
      ctx.stroke(path);
    }
    ctx.strokeStyle = spec ? "rgba(155,239,255,0.9)" : "rgba(61,224,255,0.85)";
    ctx.lineWidth = Math.max(1.5, rem * 0.11);
    ctx.stroke(path);
  }

  const nh = Math.max(6, L.rowH * 0.78);
  const radius = Math.min(nh / 2, rem * 0.35);

  /* ---- other duet track: dimmed, in its own colour, batched into one path */
  if (d.other !== null) {
    const path = new Path2D();
    let any = false;
    for (const l of linesOf(d.song, d.other)) {
      if (l.end < tStart || l.start > tEnd) continue;
      for (const n of l.notes) {
        const x = tx(v, L, n.start);
        const w = Math.max(3, n.duration * v.pps - 1);
        if (x > L.w || x + w < L.gutter) continue;
        rr(path, x, py(L, n.pitch) + (L.rowH - nh) / 2, w, nh, radius);
        any = true;
      }
    }
    if (any) {
      const oc = trackColor(d.other);
      ctx.globalAlpha = 0.2;
      ctx.fillStyle = oc;
      ctx.fill(path);
      ctx.globalAlpha = 0.55;
      ctx.strokeStyle = oc;
      ctx.lineWidth = 1.2;
      ctx.setLineDash([6, 4]);
      ctx.stroke(path);
      ctx.setLineDash([]);
      ctx.globalAlpha = 1;
    }
  }

  /* ---- notes */
  ctx.textBaseline = "middle";
  const noteFont = `600 ${Math.max(10, Math.min(nh * 0.62, rem * 0.85))}px ${FONT_UI}`;
  ctx.font = noteFont;
  const pulse = 0.5 + 0.5 * Math.sin(performance.now() / 180);
  lines.forEach((l, li) => {
    if (l.end < tStart || l.start > tEnd) return;
    l.notes.forEach((n, ni) => {
      const x = tx(v, L, n.start);
      const w = Math.max(3, n.duration * v.pps - 1);
      if (x > L.w || x + w < L.gutter) return;
      const key = refKey({ line: li, note: ni });
      const y = py(L, n.pitch) + (L.rowH - nh) / 2;
      const selected = d.sel.has(key);
      const unsure = isUncertain(n);
      rr(ctx, x, y, w, nh, radius);
      if (selected) {
        ctx.shadowColor = n.kind === "golden" ? C.gold : col;
        ctx.shadowBlur = rem * 0.9;
      }
      ctx.fillStyle = noteFill(n, d.track);
      ctx.globalAlpha = selected || d.hoverKey === key || n.kind === "freestyle" ? 1 : 0.94;
      ctx.fill();
      ctx.globalAlpha = 1;
      if (selected) ctx.shadowBlur = 0;
      if (n.kind === "freestyle") {
        ctx.setLineDash([4, 3]);
        ctx.strokeStyle = C.mute;
        ctx.lineWidth = 1.5;
        ctx.stroke();
        ctx.setLineDash([]);
      }
      if (n.kind === "rapGolden") {
        ctx.strokeStyle = C.gold;
        ctx.lineWidth = 2;
        ctx.stroke();
      }
      if (unsure) {
        ctx.strokeStyle = C.amber;
        ctx.lineWidth = 2;
        ctx.setLineDash([5, 3]);
        ctx.stroke();
        ctx.setLineDash([]);
      }
      if (selected) {
        ctx.strokeStyle = "#FFFFFF";
        ctx.lineWidth = 2;
        ctx.stroke();
      }
      if (d.reviewKey === key) {
        rr(ctx, x - 4, y - 4, w + 8, nh + 8, radius + 4);
        ctx.strokeStyle = `rgba(124,240,169,${0.45 + 0.55 * pulse})`;
        ctx.lineWidth = 2.5;
        ctx.stroke();
      }
      // top sheen
      ctx.fillStyle = "rgba(255,255,255,0.16)";
      ctx.fillRect(x + 2, y + 1.5, Math.max(0, w - 4), Math.max(1, nh * 0.18));
      // label (clipped by measuring instead of a clip region: much cheaper per frame)
      const label = n.text.replace(/~/g, "").trim() || (n.text.includes("~") ? "~" : "");
      if (label && w > rem * 1.1) {
        ctx.fillStyle = n.kind === "freestyle" ? C.ink : "#1A0612";
        ctx.fillText(fitText(ctx, label, w - rem * 0.5), x + rem * 0.35, y + nh / 2 + 0.5);
      }
      if (unsure) {
        ctx.fillStyle = C.amber;
        ctx.beginPath();
        ctx.arc(x + w, y, Math.max(3, rem * 0.22), 0, Math.PI * 2);
        ctx.fill();
      }
    });
  });

  /* ---- chips row */
  ctx.fillStyle = "#100C25";
  ctx.fillRect(L.gutter, L.chipsTop, L.w - L.gutter, L.chipsH);
  ctx.font = `500 ${Math.round(rem * 0.88)}px ${FONT_UI}`;
  lines.forEach((l, li) => {
    if (l.end < tStart || l.start > tEnd) return;
    l.notes.forEach((n, ni) => {
      const x = tx(v, L, n.start);
      const w = Math.max(4, n.duration * v.pps - 2);
      if (x > L.w || x + w < L.gutter) return;
      const key = refKey({ line: li, note: ni });
      const y = L.chipsTop + L.chipsH * 0.16;
      const h = L.chipsH * 0.68;
      const selected = d.sel.has(key);
      const unsure = isUncertain(n);
      rr(ctx, x, y, w, h, rem * 0.3);
      ctx.fillStyle = selected ? (d.track % 2 ? "#163E52" : "#43204F") : unsure ? "rgba(255,165,61,0.16)" : "#231B47";
      ctx.fill();
      ctx.lineWidth = selected ? 2 : 1;
      ctx.strokeStyle = selected ? col : unsure ? "rgba(255,165,61,0.75)" : "#3A3266";
      ctx.stroke();
      const label = n.text.replace(/~/g, "").trim() || (n.text.includes("~") ? "~" : "");
      if (w > rem * 0.8 && label) {
        ctx.fillStyle = unsure ? "#FFD29A" : selected ? "#FFFFFF" : C.ink;
        ctx.fillText(fitText(ctx, label, w - rem * 0.5), x + rem * 0.4, y + h / 2 + 0.5);
      }
    });
  });

  /* ---- waveform */
  ctx.fillStyle = "#0A081C";
  ctx.fillRect(L.gutter, L.waveTop, L.w - L.gutter, L.waveH);
  // note extents
  ctx.fillStyle = d.track % 2 ? "rgba(61,224,255,0.07)" : "rgba(255,61,139,0.08)";
  lines.forEach((l) => {
    if (l.end < tStart || l.start > tEnd) return;
    for (const n of l.notes) ctx.fillRect(tx(v, L, n.start), L.waveTop, n.duration * v.pps, L.waveH);
  });
  const mid = L.waveTop + L.waveH / 2;
  if (d.peaks) {
    const { hop, peak, rms } = d.peaks;
    // four batched paths (peak/rms x played/upcoming) instead of two fillRects per pixel
    const pk = [new Path2D(), new Path2D()];
    const rm2 = [new Path2D(), new Path2D()];
    for (let x = Math.floor(L.gutter); x < L.w; x++) {
      const a = xt(v, L, x);
      const b = xt(v, L, x + 1);
      const i0 = Math.max(0, Math.floor(a / hop));
      const i1 = Math.min(peak.length, Math.max(i0 + 1, Math.ceil(b / hop)));
      if (i0 >= peak.length) break;
      if (b < 0) continue;
      let mx = 0;
      let rm = 0;
      for (let i = i0; i < i1; i++) {
        if (peak[i] > mx) mx = peak[i];
        if (rms[i] > rm) rm = rms[i];
      }
      const hp = mx * (L.waveH * 0.46);
      const hr = rm * (L.waveH * 0.46);
      const k = a < d.now ? 0 : 1;
      if (hp > 0.25) pk[k].rect(x, mid - hp, 1, hp * 2);
      if (hr > 0.25) rm2[k].rect(x, mid - hr, 1, hr * 2);
    }
    ctx.fillStyle = "rgba(61,224,255,0.38)";
    ctx.fill(pk[0]);
    ctx.fillStyle = "rgba(61,224,255,0.25)";
    ctx.fill(pk[1]);
    ctx.fillStyle = "rgba(155,239,255,0.85)";
    ctx.fill(rm2[0]);
    ctx.fillStyle = "rgba(61,224,255,0.65)";
    ctx.fill(rm2[1]);
  } else {
    ctx.fillStyle = C.mute;
    ctx.font = `500 ${Math.round(rem * 0.8)}px ${FONT_UI}`;
    ctx.fillText(tr("ed.loadingWave"), L.gutter + rem, mid);
  }
  if (d.snap && d.onsets.length) {
    ctx.fillStyle = "rgba(255,197,61,0.85)";
    for (const o of d.onsets) {
      if (o < tStart || o > tEnd) continue;
      const x = tx(v, L, o);
      ctx.beginPath();
      ctx.moveTo(x - rem * 0.22, L.waveTop);
      ctx.lineTo(x + rem * 0.22, L.waveTop);
      ctx.lineTo(x, L.waveTop + rem * 0.35);
      ctx.fill();
      ctx.fillRect(x - 0.5, L.waveTop, 1, L.waveH * 0.18);
    }
  }
  ctx.restore(); // clip

  /* ---- separators */
  ctx.fillStyle = C.line;
  ctx.fillRect(0, L.chipsTop, L.w, 1);
  ctx.fillRect(0, L.waveTop, L.w, 1);

  /* ---- gutter */
  ctx.fillStyle = "#0B0920";
  ctx.fillRect(0, L.rollTop, L.gutter, L.h - L.rollTop);
  ctx.fillStyle = C.line;
  ctx.fillRect(L.gutter - 1, L.rollTop, 1, L.h - L.rollTop);
  ctx.font = `500 ${Math.round(rem * 0.68)}px ${FONT_UI}`;
  ctx.textBaseline = "middle";
  for (let p = L.pitchLo; p <= L.pitchHi; p++) {
    const pc = ((p % 12) + 12) % 12;
    const show = pc === 0 || (L.rowH > rem * 1.05 && !BLACK.has(pc));
    if (!show) continue;
    ctx.fillStyle = pc === 0 ? C.ink : C.mute;
    ctx.fillText(noteName(p), rem * 0.45, py(L, p) + L.rowH / 2);
  }
  ctx.font = `700 ${Math.round(rem * 0.6)}px ${FONT_UI}`;
  ctx.fillStyle = C.mute;
  ctx.fillText("TEXT", rem * 0.45, L.chipsTop + L.chipsH / 2);
  ctx.fillText(d.showSpectro ? "VOX" : "VOX", rem * 0.45, L.waveTop + L.waveH / 2);

  /* ---- ruler */
  const rT = L.rulerTop;
  ctx.fillStyle = "#0A0818";
  ctx.fillRect(0, rT, L.w, L.rulerH);
  ctx.fillStyle = C.line;
  ctx.fillRect(0, L.rollTop - 1, L.w, 1);
  const steps = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60];
  const step = steps.find((s) => s * v.pps >= rem * 5) ?? 60;
  const minor = step / 5;
  ctx.font = `500 ${Math.round(rem * 0.72)}px ${FONT_UI}`;
  ctx.textBaseline = "alphabetic";
  const tickBase = L.stripTop;
  for (let t = Math.floor(tStart / minor) * minor; t <= tEnd; t += minor) {
    if (t < 0) continue;
    const x = Math.round(tx(v, L, t));
    if (x < L.gutter) continue;
    const major = Math.abs(t / step - Math.round(t / step)) < 1e-6;
    ctx.fillStyle = major ? "rgba(243,240,255,0.5)" : "rgba(243,240,255,0.18)";
    ctx.fillRect(x, tickBase - (major ? rem * 0.55 : rem * 0.28), 1, major ? rem * 0.55 : rem * 0.28);
    if (major) {
      ctx.fillStyle = C.mute;
      ctx.fillText(fmtTime(t, step < 1 ? 1 : 0), x + 4, rT + rem * 0.95);
    }
  }
  /* ---- line handle strip: one bar per line, grips at both ends (drag = move, Shift = stretch) */
  ctx.save();
  ctx.beginPath();
  ctx.rect(L.gutter, L.stripTop, L.w - L.gutter, L.stripH);
  ctx.clip();
  ctx.fillStyle = "#0E0B24";
  ctx.fillRect(L.gutter, L.stripTop, L.w - L.gutter, L.stripH);
  const sy = L.stripTop + L.stripH * 0.18;
  const sh = L.stripH * 0.64;
  const grip = Math.max(6, rem * 0.5);
  ctx.font = `700 ${Math.round(rem * 0.6)}px ${FONT_UI}`;
  ctx.textBaseline = "middle";
  lines.forEach((l, i) => {
    if (l.end < tStart - 1 || l.start > tEnd + 1) return;
    const x0 = tx(v, L, l.start);
    const x1 = tx(v, L, l.end);
    const focus = i === d.focusLine;
    const active = d.dragLine === i;
    const hov = d.hoverHandle?.line === i ? d.hoverHandle.part : null;
    rr(ctx, x0, sy, Math.max(4, x1 - x0), sh, sh / 2);
    ctx.fillStyle = active ? col : focus ? (d.track % 2 ? "rgba(61,224,255,0.35)" : "rgba(255,61,139,0.35)") : "rgba(169,162,198,0.16)";
    ctx.fill();
    if (hov === "body" || active) {
      ctx.strokeStyle = "rgba(255,255,255,0.7)";
      ctx.lineWidth = 1;
      ctx.stroke();
    }
    for (const [part, gx] of [
      ["start", x0],
      ["end", x1 - grip],
    ] as const) {
      rr(ctx, gx, sy - 1, grip, sh + 2, 3);
      ctx.fillStyle = hov === part || active ? "#FFFFFF" : focus ? col : "rgba(169,162,198,0.55)";
      ctx.fill();
      ctx.fillStyle = "rgba(14,11,31,0.7)";
      ctx.fillRect(gx + grip / 2 - 1.5, sy + sh * 0.25, 1, sh * 0.5);
      ctx.fillRect(gx + grip / 2 + 0.5, sy + sh * 0.25, 1, sh * 0.5);
    }
    if (x1 - x0 > grip * 2 + rem * 1.6) {
      ctx.fillStyle = active || focus ? "#FFFFFF" : "rgba(243,240,255,0.75)";
      ctx.fillText(`L${i + 1}`, x0 + grip + rem * 0.3, sy + sh / 2 + 0.5);
    }
  });
  if (d.dragGhost) {
    const g = d.dragGhost;
    const gx0 = tx(v, L, g.start);
    const gx1 = tx(v, L, g.end);
    ctx.setLineDash([4, 3]);
    ctx.strokeStyle = "rgba(243,240,255,0.65)";
    ctx.lineWidth = 1;
    rr(ctx, gx0 + 0.5, sy + 0.5, Math.max(4, gx1 - gx0) - 1, sh - 1, sh / 2);
    ctx.stroke();
    ctx.setLineDash([]);
  }
  ctx.restore();
  if (d.loop) {
    const x0 = tx(v, L, d.loop.start);
    const x1 = tx(v, L, d.loop.end);
    ctx.fillStyle = C.p2;
    ctx.fillRect(x0, L.stripTop - 3, x1 - x0, 3);
  }
  if (d.dragGhost?.label && d.dragLine !== null) {
    const dl = lines[d.dragLine];
    if (dl) {
      ctx.font = `700 ${Math.round(rem * 0.75)}px ${FONT_UI}`;
      const lw = ctx.measureText(d.dragGhost.label).width + rem;
      const lx = Math.min(L.w - lw - 4, Math.max(L.gutter + 4, tx(v, L, dl.end) + rem * 0.5));
      const ly = L.rulerTop + rem * 0.25;
      rr(ctx, lx, ly, lw, rem * 1.35, rem * 0.4);
      ctx.fillStyle = col;
      ctx.fill();
      ctx.fillStyle = "#12061A";
      ctx.textBaseline = "middle";
      ctx.fillText(d.dragGhost.label, lx + rem * 0.5, ly + rem * 0.7);
    }
  }
  ctx.fillStyle = "#0A0818";
  ctx.fillRect(0, rT, L.gutter, L.rulerH - 1);
  ctx.font = `700 ${Math.round(rem * 0.6)}px ${FONT_UI}`;
  ctx.fillStyle = col;
  ctx.textBaseline = "middle";
  ctx.fillText(d.song.tracks.length > 1 ? (d.song.tracks[d.track]?.name || `P${d.track + 1}`).slice(0, 5) : "LINE", rem * 0.45, L.stripTop + L.stripH / 2);

  /* ---- minimap */
  drawMinimap(ctx, d);

  /* ---- tap in progress */
  if (d.tapDown !== null) {
    const x0 = tx(v, L, d.tapDown);
    const x1 = tx(v, L, d.now);
    ctx.fillStyle = "rgba(124,240,169,0.25)";
    ctx.fillRect(x0, L.rollTop, Math.max(2, x1 - x0), L.rollH + L.chipsH + L.waveH);
  }

  /* ---- playhead */
  const px = tx(v, L, d.now);
  if (px >= L.gutter && px <= L.w) {
    const pc = d.tapMode ? C.ok : "#FFFFFF";
    ctx.fillStyle = pc;
    ctx.globalAlpha = 0.9;
    ctx.fillRect(Math.round(px) - 1, rT, 2, L.h - rT);
    ctx.globalAlpha = 1;
    ctx.beginPath();
    ctx.moveTo(px - rem * 0.45, rT);
    ctx.lineTo(px + rem * 0.45, rT);
    ctx.lineTo(px + rem * 0.45, rT + rem * 0.7);
    ctx.lineTo(px, rT + rem * 1.15);
    ctx.lineTo(px - rem * 0.45, rT + rem * 0.7);
    ctx.closePath();
    ctx.fill();
  }

  /* ---- box select */
  if (d.box) {
    const x = Math.min(d.box.x0, d.box.x1);
    const y = Math.min(d.box.y0, d.box.y1);
    const w = Math.abs(d.box.x1 - d.box.x0);
    const h = Math.abs(d.box.y1 - d.box.y0);
    ctx.fillStyle = "rgba(61,224,255,0.08)";
    ctx.fillRect(x, y, w, h);
    ctx.strokeStyle = C.p2;
    ctx.setLineDash([5, 4]);
    ctx.lineWidth = 1;
    ctx.strokeRect(x + 0.5, y + 0.5, w, h);
    ctx.setLineDash([]);
  }
  ctx.restore();
}

/** Truncate a label to fit maxW px (with a cheap per-font cache of character widths). */
const widthCache = new Map<string, number>();
function textW(ctx: CanvasRenderingContext2D, s: string): number {
  const k = ctx.font + "|" + s;
  let w = widthCache.get(k);
  if (w === undefined) {
    w = ctx.measureText(s).width;
    if (widthCache.size > 5000) widthCache.clear();
    widthCache.set(k, w);
  }
  return w;
}
function fitText(ctx: CanvasRenderingContext2D, s: string, maxW: number): string {
  if (textW(ctx, s) <= maxW) return s;
  let lo = 0;
  let hi = s.length;
  while (lo < hi) {
    const m = (lo + hi + 1) >> 1;
    if (textW(ctx, s.slice(0, m) + "…") <= maxW) lo = m;
    else hi = m - 1;
  }
  if (lo > 0) return s.slice(0, lo) + "…";
  // too narrow for an ellipsis: as many plain characters as fit (a clipped hint beats an empty chip)
  let k = 0;
  while (k < s.length && textW(ctx, s.slice(0, k + 1)) <= maxW) k++;
  return s.slice(0, k);
}

/* ------------------------------------------------------------------ hit testing */

export type Hit =
  | { kind: "note"; ref: NoteRef; part: "body" | "start" | "end"; zone: "roll" | "chips" }
  | { kind: "line"; line: number; part: "body" | "start" | "end" }
  | { kind: "minimap" }
  | { kind: "ruler" }
  | { kind: "empty"; zone: "roll" | "chips" | "wave" | "gutter" };

export function hitTest(song: Song, track: number, v: View, L: Layout, x: number, y: number, rem = 16): Hit {
  if (y < L.miniH) return x >= L.gutter ? { kind: "minimap" } : { kind: "ruler" };
  if (y < L.rollTop) {
    if (y >= L.stripTop && x >= L.gutter) {
      const lines = linesOf(song, track);
      const grip = Math.max(6, rem * 0.5);
      let best: Hit | null = null;
      for (let i = 0; i < lines.length; i++) {
        const x0 = tx(v, L, lines[i].start);
        const x1 = tx(v, L, lines[i].end);
        if (x < x0 - 3 || x > x1 + 3) continue;
        const part = x < x0 + grip + 1 ? "start" : x > x1 - grip - 1 ? "end" : "body";
        // prefer a grip over another line's body when lines touch
        if (!best || part !== "body") best = { kind: "line", line: i, part };
      }
      if (best) return best;
    }
    return { kind: "ruler" };
  }
  if (x < L.gutter) return { kind: "empty", zone: "gutter" };
  const zone: "roll" | "chips" | "wave" = y < L.chipsTop ? "roll" : y < L.waveTop ? "chips" : "wave";
  if (zone === "wave") return { kind: "empty", zone };
  const lines = linesOf(song, track);
  const t = xt(v, L, x);
  const nh = Math.max(6, L.rowH * 0.78);
  let best: Hit | null = null;
  for (let li = 0; li < lines.length; li++) {
    const l = lines[li];
    const pad = 12 / v.pps;
    if (t < l.start - pad || t > l.end + pad) continue;
    for (let ni = 0; ni < l.notes.length; ni++) {
      const n = l.notes[ni];
      const x0 = tx(v, L, n.start);
      const x1 = x0 + Math.max(3, n.duration * v.pps);
      if (zone === "roll") {
        const y0 = py(L, n.pitch) + (L.rowH - nh) / 2;
        if (y < y0 - 2 || y > y0 + nh + 2) continue;
      }
      const edge = Math.min(7, (x1 - x0) / 4);
      if (x < x0 - 3 || x > x1 + 3) continue;
      const part = x < x0 + edge ? "start" : x > x1 - edge ? "end" : "body";
      best = { kind: "note", ref: { line: li, note: ni }, part, zone };
    }
  }
  return best ?? { kind: "empty", zone };
}

export function boxSelect(
  song: Song,
  track: number,
  v: View,
  L: Layout,
  box: { x0: number; y0: number; x1: number; y1: number },
): NoteRef[] {
  const xa = Math.min(box.x0, box.x1);
  const xb = Math.max(box.x0, box.x1);
  const ya = Math.min(box.y0, box.y1);
  const yb = Math.max(box.y0, box.y1);
  const timeOnly = ya >= L.chipsTop;
  const nh = Math.max(6, L.rowH * 0.78);
  const out: NoteRef[] = [];
  linesOf(song, track).forEach((l, li) =>
    l.notes.forEach((n, ni) => {
      const x0 = tx(v, L, n.start);
      const x1 = x0 + n.duration * v.pps;
      if (x1 < xa || x0 > xb) return;
      if (!timeOnly) {
        const y0 = py(L, n.pitch) + (L.rowH - nh) / 2;
        if (y0 + nh < ya || y0 > yb) return;
      }
      out.push({ line: li, note: ni });
    }),
  );
  return out;
}

/* ------------------------------------------------------------------ live preview */

/** Small sing-screen style rendering of one line: note bars + lyrics with sung fill. */
export function drawPreview(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  rem: number,
  line: Line | undefined,
  next: Line | undefined,
  now: number,
): void {
  const g = ctx.createLinearGradient(0, 0, 0, h);
  g.addColorStop(0, "#181134");
  g.addColorStop(1, "#0B081B");
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);
  if (!line || !line.notes.length) {
    ctx.fillStyle = C.mute;
    ctx.font = `500 ${rem}px ${FONT_UI}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(tr("ed.noLine"), w / 2, h / 2);
    ctx.textAlign = "left";
    return;
  }
  const pad = rem * 1.2;
  const barTop = rem * 0.8;
  const barH = h * 0.46;
  let lo = Infinity;
  let hi = -Infinity;
  for (const n of line.notes) {
    lo = Math.min(lo, n.pitch);
    hi = Math.max(hi, n.pitch);
  }
  lo -= 2;
  hi += 2;
  const span = Math.max(1, line.end - line.start);
  const X = (t: number) => pad + ((t - line.start) / span) * (w - 2 * pad);
  const rowH = barH / (hi - lo + 1);
  const bh = Math.max(5, Math.min(rowH * 0.9, rem * 0.75));
  for (const n of line.notes) {
    const x = X(n.start);
    const bw = Math.max(3, (n.duration / span) * (w - 2 * pad) - 2);
    const y = barTop + (hi - n.pitch) * rowH + (rowH - bh) / 2;
    rr(ctx, x, y, bw, bh, bh / 2);
    ctx.fillStyle = "rgba(255,255,255,0.10)";
    ctx.fill();
    ctx.strokeStyle = n.kind === "golden" ? C.gold : "rgba(255,255,255,0.35)";
    ctx.lineWidth = 1;
    ctx.stroke();
    const done = Math.max(0, Math.min(1, (now - n.start) / n.duration));
    if (done > 0) {
      rr(ctx, x, y, bw * done, bh, bh / 2);
      ctx.fillStyle = n.kind === "golden" ? C.gold : n.kind === "freestyle" ? C.mute : C.p1;
      ctx.fill();
    }
  }
  const ph = X(now);
  if (now >= line.start - 0.5 && now <= line.end + 0.5) {
    ctx.fillStyle = "rgba(255,255,255,0.55)";
    ctx.fillRect(Math.max(pad, Math.min(w - pad, ph)), barTop - 2, 1.5, barH + 4);
  }
  // lyrics
  const textY = barTop + barH + (h - barTop - barH) * 0.42;
  let size = rem * 1.45;
  const texts = line.notes.map((n) => n.text.replace(/~/g, ""));
  const full = texts.join("");
  ctx.font = `700 ${size}px ${FONT_DISPLAY}`;
  let tw = ctx.measureText(full).width;
  if (tw > w - 2 * pad) {
    size *= (w - 2 * pad) / tw;
    ctx.font = `700 ${size}px ${FONT_DISPLAY}`;
    tw = ctx.measureText(full).width;
  }
  ctx.textBaseline = "middle";
  let x = (w - tw) / 2;
  line.notes.forEach((n, i) => {
    const s = texts[i];
    const sw = ctx.measureText(s).width;
    ctx.fillStyle = "rgba(243,240,255,0.85)";
    ctx.fillText(s, x, textY);
    const done = Math.max(0, Math.min(1, (now - n.start) / n.duration));
    if (done > 0) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(x, textY - size, sw * done, size * 2);
      ctx.clip();
      ctx.fillStyle = n.kind === "golden" ? C.gold : C.p1;
      ctx.fillText(s, x, textY);
      ctx.restore();
    }
    x += sw;
  });
  if (next) {
    ctx.font = `500 ${rem * 0.8}px ${FONT_UI}`;
    ctx.fillStyle = "rgba(169,162,198,0.75)";
    const nt = next.notes.map((n) => n.text.replace(/~/g, "")).join("").trim();
    const nw = ctx.measureText(nt).width;
    ctx.fillText(nt, Math.max(pad, (w - nw) / 2), h - rem * 0.75);
  }
}
