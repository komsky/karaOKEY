/**
 * Canvas2D renderer + hit testing for the editor timeline (piano roll, chips, waveform, ruler).
 * Stateless: everything comes in through DrawData; called from the editor's own rAF loop.
 */
import type { Line, Note, Song } from "../chart/types";
import { isUncertain, linesOf, refKey, type NoteRef } from "./model";
import type { Peaks } from "./waveform";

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
  rulerH: number;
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
  const rulerH = Math.round(2.2 * rem);
  const chipsH = Math.round(2.6 * rem);
  const waveH = Math.round(Math.max(4.5 * rem, h * 0.17));
  const rollTop = rulerH;
  const rollH = Math.max(40, h - rulerH - chipsH - waveH);
  const rowH = rollH / (pitchHi - pitchLo + 1);
  return {
    w,
    h,
    gutter,
    rulerH,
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

export interface DrawData {
  song: Song;
  track: number;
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
  loop: { start: number; end: number } | null;
  box: { x0: number; y0: number; x1: number; y1: number } | null;
  focusLine: number;
  tapMode: boolean;
  /** time of the in-progress tap (Space held), if any */
  tapDown: number | null;
  hoverKey: string | null;
  duration: number;
}

const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
const BLACK = new Set([1, 3, 6, 8, 10]);
export function noteName(m: number): string {
  const r = Math.round(m);
  return NOTE_NAMES[((r % 12) + 12) % 12] + (Math.floor(r / 12) - 1);
}

function rr(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  const rad = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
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

function noteFill(n: Note): string {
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
      return C.p1;
  }
}

export function drawEditor(ctx: CanvasRenderingContext2D, d: DrawData): void {
  const { layout: L, view: v, rem } = d;
  const lines = linesOf(d.song, d.track);
  const tStart = v.t0;
  const tEnd = xt(v, L, L.w);
  ctx.save();
  ctx.fillStyle = C.stage;
  ctx.fillRect(0, 0, L.w, L.h);

  /* ---- piano roll background */
  for (let p = L.pitchLo; p <= L.pitchHi; p++) {
    const y = py(L, p);
    const pc = ((p % 12) + 12) % 12;
    ctx.fillStyle = BLACK.has(pc) ? "#110C26" : "#151030";
    ctx.fillRect(L.gutter, y, L.w - L.gutter, Math.ceil(L.rowH));
    if (pc === 0) {
      ctx.fillStyle = "rgba(255,255,255,0.07)";
      ctx.fillRect(L.gutter, y + L.rowH - 1, L.w - L.gutter, 1);
    }
  }

  /* ---- line bands */
  ctx.save();
  ctx.beginPath();
  ctx.rect(L.gutter, 0, L.w - L.gutter, L.h);
  ctx.clip();
  lines.forEach((l, i) => {
    if (l.end < tStart - 1 || l.start > tEnd + 1) return;
    const x0 = tx(v, L, l.start);
    const x1 = tx(v, L, l.end);
    if (i === d.focusLine) {
      ctx.fillStyle = "rgba(255,255,255,0.035)";
      ctx.fillRect(x0, L.rollTop, x1 - x0, L.rollH + L.chipsH + L.waveH);
    }
    ctx.fillStyle = i === d.focusLine ? "rgba(255,61,139,0.55)" : "rgba(255,255,255,0.10)";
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
    ctx.strokeStyle = "rgba(61,224,255,0.10)";
    ctx.lineWidth = Math.max(6, L.rowH * 0.9);
    ctx.stroke(path);
    ctx.strokeStyle = "rgba(61,224,255,0.85)";
    ctx.lineWidth = Math.max(1.5, rem * 0.11);
    ctx.stroke(path);
  }

  /* ---- notes */
  const nh = Math.max(6, L.rowH * 0.78);
  ctx.textBaseline = "middle";
  const noteFont = `600 ${Math.max(10, Math.min(nh * 0.62, rem * 0.85))}px ${FONT_UI}`;
  lines.forEach((l, li) => {
    if (l.end < tStart || l.start > tEnd) return;
    l.notes.forEach((n, ni) => {
      const key = refKey({ line: li, note: ni });
      const x = tx(v, L, n.start);
      const w = Math.max(3, n.duration * v.pps - 1);
      if (x > L.w || x + w < L.gutter) return;
      const y = py(L, n.pitch) + (L.rowH - nh) / 2;
      const selected = d.sel.has(key);
      const unsure = isUncertain(n);
      ctx.save();
      if (selected) {
        ctx.shadowColor = n.kind === "golden" ? C.gold : C.p1;
        ctx.shadowBlur = rem * 0.9;
      }
      rr(ctx, x, y, w, nh, Math.min(nh / 2, rem * 0.35));
      ctx.fillStyle = noteFill(n);
      ctx.globalAlpha = selected || d.hoverKey === key ? 1 : n.kind === "freestyle" ? 1 : 0.94;
      ctx.fill();
      ctx.globalAlpha = 1;
      ctx.shadowBlur = 0;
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
      // top sheen
      ctx.fillStyle = "rgba(255,255,255,0.16)";
      ctx.fillRect(x + 2, y + 1.5, Math.max(0, w - 4), Math.max(1, nh * 0.18));
      // label
      const label = n.text.replace(/~/g, "").trim() || (n.text.includes("~") ? "~" : "");
      if (label && w > rem * 1.1) {
        ctx.font = noteFont;
        ctx.fillStyle = n.kind === "freestyle" ? C.ink : "#1A0612";
        ctx.save();
        ctx.beginPath();
        ctx.rect(x + 3, y, w - 6, nh);
        ctx.clip();
        ctx.fillText(label, x + rem * 0.35, y + nh / 2 + 0.5);
        ctx.restore();
      }
      if (unsure) {
        ctx.fillStyle = C.amber;
        ctx.beginPath();
        ctx.arc(x + w, y, Math.max(3, rem * 0.22), 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    });
  });

  /* ---- chips row */
  ctx.fillStyle = "#100C25";
  ctx.fillRect(L.gutter, L.chipsTop, L.w - L.gutter, L.chipsH);
  const chipFont = `500 ${Math.round(rem * 0.88)}px ${FONT_UI}`;
  ctx.font = chipFont;
  lines.forEach((l, li) => {
    if (l.end < tStart || l.start > tEnd) return;
    l.notes.forEach((n, ni) => {
      const key = refKey({ line: li, note: ni });
      const x = tx(v, L, n.start);
      const w = Math.max(4, n.duration * v.pps - 2);
      if (x > L.w || x + w < L.gutter) return;
      const y = L.chipsTop + L.chipsH * 0.16;
      const h = L.chipsH * 0.68;
      const selected = d.sel.has(key);
      const unsure = isUncertain(n);
      rr(ctx, x, y, w, h, rem * 0.3);
      ctx.fillStyle = selected ? "#43204F" : unsure ? "rgba(255,165,61,0.16)" : "#231B47";
      ctx.fill();
      ctx.lineWidth = selected ? 2 : 1;
      ctx.strokeStyle = selected ? C.p1 : unsure ? "rgba(255,165,61,0.75)" : "#3A3266";
      ctx.stroke();
      const label = n.text.replace(/~/g, "").trim() || (n.text.includes("~") ? "~" : "");
      if (w > rem * 0.8 && label) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(x + 2, y, w - 4, h);
        ctx.clip();
        ctx.fillStyle = unsure ? "#FFD29A" : selected ? "#FFFFFF" : C.ink;
        ctx.fillText(label, x + rem * 0.4, y + h / 2 + 0.5);
        ctx.restore();
      }
    });
  });

  /* ---- waveform */
  ctx.fillStyle = "#0A081C";
  ctx.fillRect(L.gutter, L.waveTop, L.w - L.gutter, L.waveH);
  // note extents
  ctx.fillStyle = "rgba(255,61,139,0.08)";
  lines.forEach((l) => {
    if (l.end < tStart || l.start > tEnd) return;
    for (const n of l.notes) ctx.fillRect(tx(v, L, n.start), L.waveTop, n.duration * v.pps, L.waveH);
  });
  const mid = L.waveTop + L.waveH / 2;
  if (d.peaks) {
    const { hop, peak, rms } = d.peaks;
    for (let x = Math.floor(L.gutter); x < L.w; x++) {
      const a = xt(v, L, x);
      const b = xt(v, L, x + 1);
      const i0 = Math.max(0, Math.floor(a / hop));
      const i1 = Math.min(peak.length, Math.max(i0 + 1, Math.ceil(b / hop)));
      if (i0 >= peak.length) break;
      let mx = 0;
      let rm = 0;
      for (let i = i0; i < i1; i++) {
        if (peak[i] > mx) mx = peak[i];
        if (rms[i] > rm) rm = rms[i];
      }
      const hp = mx * (L.waveH * 0.46);
      const hr = rm * (L.waveH * 0.46);
      const played = a < d.now;
      ctx.fillStyle = played ? "rgba(61,224,255,0.38)" : "rgba(61,224,255,0.25)";
      ctx.fillRect(x, mid - hp, 1, hp * 2);
      ctx.fillStyle = played ? "rgba(155,239,255,0.85)" : "rgba(61,224,255,0.65)";
      ctx.fillRect(x, mid - hr, 1, hr * 2);
    }
  } else {
    ctx.fillStyle = C.mute;
    ctx.font = `500 ${Math.round(rem * 0.8)}px ${FONT_UI}`;
    ctx.fillText("Loading waveform…", L.gutter + rem, mid);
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
  ctx.fillRect(0, L.rulerH, L.gutter, L.h - L.rulerH);
  ctx.fillStyle = C.line;
  ctx.fillRect(L.gutter - 1, L.rulerH, 1, L.h - L.rulerH);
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
  ctx.fillText("VOX", rem * 0.45, L.waveTop + L.waveH / 2);

  /* ---- ruler */
  ctx.fillStyle = "#0A0818";
  ctx.fillRect(0, 0, L.w, L.rulerH);
  ctx.fillStyle = C.line;
  ctx.fillRect(0, L.rulerH - 1, L.w, 1);
  const steps = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60];
  const step = steps.find((s) => s * v.pps >= rem * 5) ?? 60;
  const minor = step / 5;
  ctx.font = `500 ${Math.round(rem * 0.72)}px ${FONT_UI}`;
  ctx.textBaseline = "alphabetic";
  for (let t = Math.floor(tStart / minor) * minor; t <= tEnd; t += minor) {
    if (t < 0) continue;
    const x = Math.round(tx(v, L, t));
    if (x < L.gutter) continue;
    const major = Math.abs(t / step - Math.round(t / step)) < 1e-6;
    ctx.fillStyle = major ? "rgba(243,240,255,0.5)" : "rgba(243,240,255,0.18)";
    ctx.fillRect(x, L.rulerH - (major ? rem * 0.6 : rem * 0.3), 1, major ? rem * 0.6 : rem * 0.3);
    if (major) {
      ctx.fillStyle = C.mute;
      ctx.fillText(fmtTime(t, step < 1 ? 1 : 0), x + 4, rem * 0.95);
    }
  }
  // line numbers on ruler
  ctx.font = `700 ${Math.round(rem * 0.62)}px ${FONT_UI}`;
  lines.forEach((l, i) => {
    if (l.start < tStart || l.start > tEnd) return;
    const x = tx(v, L, l.start);
    ctx.fillStyle = i === d.focusLine ? C.p1 : "rgba(169,162,198,0.7)";
    ctx.fillText(`L${i + 1}`, x + 3, L.rulerH - rem * 0.25);
  });
  if (d.loop) {
    const x0 = tx(v, L, d.loop.start);
    const x1 = tx(v, L, d.loop.end);
    ctx.fillStyle = C.p2;
    ctx.fillRect(x0, L.rulerH - 3, x1 - x0, 3);
  }
  ctx.fillStyle = "#0A0818";
  ctx.fillRect(0, 0, L.gutter, L.rulerH);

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
    const col = d.tapMode ? C.ok : "#FFFFFF";
    ctx.fillStyle = col;
    ctx.globalAlpha = 0.9;
    ctx.fillRect(Math.round(px) - 1, L.rulerH, 2, L.h - L.rulerH);
    ctx.globalAlpha = 1;
    ctx.beginPath();
    ctx.moveTo(px - rem * 0.45, 0);
    ctx.lineTo(px + rem * 0.45, 0);
    ctx.lineTo(px + rem * 0.45, rem * 0.7);
    ctx.lineTo(px, rem * 1.15);
    ctx.lineTo(px - rem * 0.45, rem * 0.7);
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

/* ------------------------------------------------------------------ hit testing */

export type Hit =
  | { kind: "note"; ref: NoteRef; part: "body" | "start" | "end"; zone: "roll" | "chips" }
  | { kind: "ruler" }
  | { kind: "empty"; zone: "roll" | "chips" | "wave" | "gutter" };

export function hitTest(song: Song, track: number, v: View, L: Layout, x: number, y: number): Hit {
  if (y < L.rulerH) return { kind: "ruler" };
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

/** Notes intersecting a box (roll: pitch rects; chips/wave: time span only). */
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
    ctx.fillText("No line", w / 2, h / 2);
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
