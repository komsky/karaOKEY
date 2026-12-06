import { useEffect, useRef, useState } from "react";
import type { MicStream } from "./useMicStream";
import { dbToLevel } from "./notes";
import { IconAlert, IconCheck, IconMic } from "../Icons";
import { cx } from "../components";
import { t, useT } from "../../i18n";

export type MicHealth = "waiting" | "ok" | "quiet" | "flat";

const HEALTH_TEXT: Record<MicHealth, string> = {
  get waiting() { return t("meter.waiting"); },
  get ok() { return t("meter.ok"); },
  get quiet() { return t("meter.quiet"); },
  get flat() { return t("meter.flat"); },
};

/** Big live input level meter with peak hold and a plain-words verdict. */
export function MicMeter({ stream, onHealth, compact }: { stream: MicStream; onHealth?: (h: MicHealth) => void; compact?: boolean }) {
  useT(); // re-render on language change
  const barRef = useRef<HTMLDivElement>(null);
  const dbRef = useRef<HTMLSpanElement>(null);
  const [health, setHealth] = useState<MicHealth>("waiting");
  const onHealthRef = useRef(onHealth);
  onHealthRef.current = onHealth;

  useEffect(() => {
    if (stream.status !== "live") return;
    let db = -Infinity;
    let peak = 0;
    let peakAt = 0;
    let shown = 0;
    const started = performance.now();
    let lastFrame = started;
    const hist: { t: number; db: number }[] = [];
    const un = stream.subscribe((f) => {
      db = f.db;
      lastFrame = performance.now();
      hist.push({ t: lastFrame, db: Number.isFinite(f.db) ? f.db : -120 });
    });
    let raf = 0;
    const tick = () => {
      const now = performance.now();
      const lvl = now - lastFrame > 300 ? 0 : dbToLevel(db);
      // fast attack, slower release so the bar is readable from the sofa
      shown = lvl > shown ? lvl : shown + (lvl - shown) * 0.12;
      if (lvl >= peak || now - peakAt > 1200) {
        peak = Math.max(lvl, peak * (now - peakAt > 1200 ? 0.96 : 1));
        if (lvl >= peak) peakAt = now;
      }
      const el = barRef.current;
      if (el) {
        el.style.setProperty("--lvl", shown.toFixed(3));
        el.style.setProperty("--peak", peak.toFixed(3));
      }
      if (dbRef.current) {
        // loudest frame of the last ~0.3 s: steadier than the instant value, matches the bar
        let m = -Infinity;
        for (let i = hist.length - 1; i >= 0 && hist[i].t > now - 300; i--) m = Math.max(m, hist[i].db);
        dbRef.current.textContent = m > -120 ? `${Math.round(m)} dB` : "-- dB";
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    const judge = setInterval(() => {
      const now = performance.now();
      while (hist.length && hist[0].t < now - 8000) hist.shift();
      const recent = hist.filter((h) => h.t > now - 3000);
      const max3 = recent.reduce((m, h) => Math.max(m, h.db), -200);
      const max8 = hist.reduce((m, h) => Math.max(m, h.db), -200);
      let h: MicHealth = "waiting";
      if (max3 > -45) h = "ok";
      else if (now - started > 3000 && (now - lastFrame > 2000 || max3 <= -90)) h = "flat";
      else if (now - started > 8000 && max8 < -45) h = "quiet";
      else if (max8 > -45) h = "ok";
      setHealth((old) => {
        if (old !== h) onHealthRef.current?.(h);
        return h;
      });
    }, 400);
    return () => {
      un();
      cancelAnimationFrame(raf);
      clearInterval(judge);
    };
  }, [stream.status, stream.subscribe]);

  const live = stream.status === "live";
  return (
    <div className={cx("mic-meter", compact && "mic-meter--compact", live && `is-${health}`)}>
      <div className="mic-meter__row">
        <span className="mic-meter__icon" aria-hidden="true">
          <IconMic />
        </span>
        <div
          className="mic-meter__bar"
          ref={barRef}
          role="meter"
          aria-label={t("meter.level")}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <div className="mic-meter__fill" />
          <div className="mic-meter__peak" />
          <div className="mic-meter__ticks" aria-hidden="true" />
        </div>
        <span className="mic-meter__db" ref={dbRef}>
          -- dB
        </span>
      </div>
      <div className="mic-meter__verdict" role="status" aria-live="polite">
        {stream.status === "opening" && <span className="muted">{t("meter.opening")}</span>}
        {stream.status === "error" && (
          <span className="mic-warn">
            <IconAlert /> {stream.error}
          </span>
        )}
        {live && health === "ok" && (
          <span className="mic-ok">
            <IconCheck /> {HEALTH_TEXT.ok}
          </span>
        )}
        {live && health === "waiting" && <span className="muted">{HEALTH_TEXT.waiting}</span>}
        {live && health === "quiet" && (
          <span className="mic-hint">
            <IconAlert /> {HEALTH_TEXT.quiet}
          </span>
        )}
        {live && health === "flat" && (
          <span className="mic-warn">
            <IconAlert />
            <span>
              <b>{HEALTH_TEXT.flat}</b> Check Windows mic privacy (Settings &gt; Privacy &amp; security &gt; Microphone &gt; let desktop
              apps use it), the mute switch or gain knob on the mic, and that the right mic and channel are picked.
            </span>
          </span>
        )}
      </div>
    </div>
  );
}
