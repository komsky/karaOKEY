import { useEffect, useRef } from "react";
import type { MicStream } from "./useMicStream";
import { useReducedMotion } from "./useMicStream";
import { median, noteInfo, noteName } from "./notes";
import { cx } from "../components";
import { t as tNow, useT } from "../../i18n";

const WINDOW_MS = 8000;
const SPAN = 20; // semitones visible in the trace
const HOLD_MS = 900;

interface Pt {
  t: number;
  midi: number;
}

/**
 * Live pitch display: big note name, tuner needle (-50..+50 cents) and a scrolling pitch trace.
 * Draws outside React (refs + rAF) so it stays smooth on a slow TV PC.
 */
export function PitchMonitor({ stream, compact }: { stream: MicStream; compact?: boolean }) {
  const t = useT();
  const rootRef = useRef<HTMLDivElement>(null);
  const letterRef = useRef<HTMLSpanElement>(null);
  const octRef = useRef<HTMLSpanElement>(null);
  const centsRef = useRef<HTMLSpanElement>(null);
  const hzRef = useRef<HTMLSpanElement>(null);
  const needleRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const reduced = useReducedMotion();

  useEffect(() => {
    if (stream.status !== "live") return;
    const pts: Pt[] = [];
    const recent: Pt[] = [];
    let lastHz = 0;
    let lastVoiced = -1e9;
    let center = NaN;
    const un = stream.subscribe((f) => {
      const t = performance.now();
      if (Number.isFinite(f.midi) && f.hz > 0) {
        pts.push({ t, midi: f.midi });
        recent.push({ t, midi: f.midi });
        lastHz = f.hz;
        lastVoiced = t;
      } else {
        pts.push({ t, midi: NaN });
      }
    });

    let raf = 0;
    let shownName = "";
    let remPx = 18; // root font size, re-read on canvas resize: the trace scales with the UI (4K TVs, text size)
    const draw = () => {
      const now = performance.now();
      while (pts.length && pts[0].t < now - WINDOW_MS - 200) pts.shift();
      while (recent.length && (recent[0].t < now - 260 || recent.length > 9)) recent.shift();
      const held = now - lastVoiced < HOLD_MS;
      const m = recent.length ? median(recent.map((p) => p.midi)) : NaN;
      const info = noteInfo(m);
      const root = rootRef.current;
      if (info) {
        if (letterRef.current) letterRef.current.textContent = info.letter;
        if (octRef.current) octRef.current.textContent = String(info.octave);
        if (centsRef.current) centsRef.current.textContent = tNow("pm.cents", { n: `${info.cents > 0 ? "+" : info.cents < 0 ? "−" : "±"}${Math.abs(info.cents)}` });
        if (hzRef.current) hzRef.current.textContent = `${lastHz.toFixed(1)} Hz`;
        const tone = Math.abs(info.cents) <= 10 ? "in" : info.cents < 0 ? "flat" : "sharp";
        if (root) {
          root.dataset.state = "voiced";
          root.dataset.tone = tone;
          if (shownName !== info.name) {
            shownName = info.name;
            root.dataset.note = info.name;
          }
        }
        if (needleRef.current) needleRef.current.style.setProperty("--cents", String(info.cents));
      } else if (!held && root && root.dataset.state !== "idle") {
        root.dataset.state = "idle";
        root.dataset.tone = "";
        if (letterRef.current) letterRef.current.textContent = "–";
        if (octRef.current) octRef.current.textContent = "";
        if (centsRef.current) centsRef.current.textContent = tNow("pm.hum");
        if (hzRef.current) hzRef.current.textContent = "";
        if (needleRef.current) needleRef.current.style.setProperty("--cents", "0");
      } else if (held && root) {
        root.dataset.state = "held";
      }

      // ---- trace ----
      const cv = canvasRef.current;
      const g = cv?.getContext("2d");
      if (cv && g) {
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        const w = Math.round(cv.clientWidth * dpr);
        const h = Math.round(cv.clientHeight * dpr);
        if (cv.width !== w || cv.height !== h) {
          cv.width = w;
          cv.height = h;
          remPx = parseFloat(getComputedStyle(document.documentElement).fontSize) || 18;
        }
        // strokes are tuned at 1080p (1rem = 18px) and grow with the type; labels follow --fs-xs (>= 14px)
        const u = dpr * Math.max(1, remPx / 18);
        const voiced = pts.filter((p) => Number.isFinite(p.midi) && p.t > now - 2500).map((p) => p.midi);
        const target = voiced.length ? median(voiced) : Number.isFinite(center) ? center : 60;
        center = Number.isFinite(center) ? center + (target - center) * (reduced ? 1 : 0.05) : target;
        const lo = center - SPAN / 2;
        const y = (midi: number) => h - ((midi - lo) / SPAN) * h;
        const x = (t: number) => w - ((now - t) / WINDOW_MS) * w;
        g.clearRect(0, 0, w, h);
        const font = Math.round(Math.max(14, 0.78 * remPx) * dpr);
        g.font = `600 ${font}px Inter, system-ui, sans-serif`;
        g.textBaseline = "middle";
        for (let n = Math.ceil(lo); n <= lo + SPAN; n++) {
          const yy = Math.round(y(n)) + 0.5;
          const isC = ((n % 12) + 12) % 12 === 0;
          const isCur = info && n === info.midi;
          g.strokeStyle = isCur ? "rgba(124,240,169,0.55)" : isC ? "rgba(201,195,224,0.32)" : "rgba(139,92,255,0.14)";
          g.lineWidth = isCur ? 2 * u : u;
          g.beginPath();
          g.moveTo(0, yy);
          g.lineTo(w, yy);
          g.stroke();
          if (isCur || (isC && !(info && Math.abs(n - info.midi) <= 2))) {
            g.fillStyle = isCur ? "#7cf0a9" : "rgba(201,195,224,0.75)";
            g.fillText(noteName(n), 8 * u, yy - font * 0.6);
          }
        }
        g.lineCap = "round";
        g.lineJoin = "round";
        g.shadowColor = "rgba(255,61,139,0.8)";
        g.shadowBlur = 12 * u;
        g.strokeStyle = "#ff3d8b";
        g.lineWidth = 4 * u;
        g.beginPath();
        let prev: Pt | null = null;
        for (const p of pts) {
          if (!Number.isFinite(p.midi)) {
            prev = null;
            continue;
          }
          const px = x(p.t);
          const py = y(p.midi);
          if (prev && p.t - prev.t < 90 && Math.abs(p.midi - prev.midi) < 1.5) g.lineTo(px, py);
          else g.moveTo(px, py);
          prev = p;
        }
        g.stroke();
        g.shadowBlur = 0;
        const last = pts[pts.length - 1];
        if (last && Number.isFinite(last.midi)) {
          g.fillStyle = "#fff";
          g.beginPath();
          g.arc(x(last.t) - 3 * u, y(last.midi), 6 * u, 0, Math.PI * 2);
          g.fill();
        }
      }
      raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);
    return () => {
      un();
      cancelAnimationFrame(raf);
    };
  }, [stream.status, stream.subscribe, reduced]);

  return (
    <div className={cx("pitchmon", compact && "pitchmon--compact")} ref={rootRef} data-state="idle" aria-live="off">
      <div className="pitchmon__top">
        <div className="pitchmon__note" aria-label={t("pm.detected")}>
          <span className="pitchmon__letter" ref={letterRef}>
            {"–"}
          </span>
          <span className="pitchmon__oct" ref={octRef} />
        </div>
        <div className="pitchmon__tuner">
          <div className="pitchmon__readout">
            <span className="pitchmon__cents" ref={centsRef}>
              {stream.status === "live" ? t("pm.hum") : stream.status === "error" ? t("pm.unavailable") : t("meter.opening")}
            </span>
            <span className="pitchmon__hz" ref={hzRef} />
          </div>
          <div className="pitchmon__scale" aria-hidden="true">
            <span className="pitchmon__zone" />
            {[-50, -25, 0, 25, 50].map((c) => (
              <span key={c} className={cx("pitchmon__tick", c === 0 && "is-zero")} style={{ left: `${50 + c}%` }} />
            ))}
            <div className="pitchmon__needle" ref={needleRef} />
          </div>
          <div className="pitchmon__scalelbl" aria-hidden="true">
            <span>{t("pm.flat")}</span>
            <span>{t("pm.inTune")}</span>
            <span>{t("pm.sharp")}</span>
          </div>
        </div>
      </div>
      <canvas className="pitchmon__trace" ref={canvasRef} aria-label={t("pm.trace")} role="img" />
    </div>
  );
}
