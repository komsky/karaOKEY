import { useEffect, useMemo, useRef, useState } from "react";
import type { ResultsScreenProps, StageResult } from "./types";
import type { LineRating } from "../score/types";
import { ratingTitle as scoreRatingTitle } from "./deps";
import "./results.css";

const RATING_COLOR: Record<LineRating, string> = {
  perfect: "#FFC53D",
  great: "#7CF0A9",
  good: "#3DE0FF",
  ok: "#8D7BD8",
  miss: "#4A3F6B",
};

function useRatingTitle(): (t: number) => string {
  return scoreRatingTitle;
}

function CountUp({ value, delay, duration = 2200 }: { value: number; delay: number; duration?: number }) {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    let raf = 0;
    const t0 = performance.now() + delay;
    const step = (now: number) => {
      const k = Math.min(1, Math.max(0, (now - t0) / duration));
      const e = 1 - Math.pow(1 - k, 3);
      if (ref.current) ref.current.textContent = Math.round(value * e).toLocaleString("en-US");
      if (k < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [value, delay, duration]);
  return <span ref={ref}>0</span>;
}

function Stars({ value, delay }: { value: number; delay: number }) {
  // value 0..5 in half steps
  return (
    <div className="krs-stars" aria-label={`${value} of 5 stars`}>
      {[0, 1, 2, 3, 4].map((i) => {
        const fill = Math.max(0, Math.min(1, value - i));
        return (
          <svg key={i} viewBox="0 0 24 24" className="krs-star" style={{ animationDelay: `${delay + i * 140}ms` }} aria-hidden="true">
            <defs>
              <linearGradient id={`krsg${i}-${Math.round(fill * 100)}`}>
                <stop offset={`${fill * 100}%`} stopColor="#FFC53D" />
                <stop offset={`${fill * 100}%`} stopColor="rgba(255,255,255,0.12)" />
              </linearGradient>
            </defs>
            <path
              d="M12 2.6l2.9 6.1 6.6.8-4.9 4.6 1.3 6.6L12 17.4l-5.9 3.3 1.3-6.6-4.9-4.6 6.6-.8z"
              fill={`url(#krsg${i}-${Math.round(fill * 100)})`}
              stroke={fill > 0 ? "#FFD873" : "rgba(255,255,255,0.25)"}
              strokeWidth="0.8"
              strokeLinejoin="round"
            />
          </svg>
        );
      })}
    </div>
  );
}

export function ResultsScreen({ entry, players, results, onContinue }: ResultsScreenProps) {
  const ratingTitle = useRatingTitle();
  const cont = useRef(onContinue);
  cont.current = onContinue;
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const t = setTimeout(() => setReady(true), 600);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Enter" || e.key === " " || e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (!e.repeat) cont.current();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      clearTimeout(t);
      window.removeEventListener("keydown", onKey, true);
    };
  }, []);

  const rows = useMemo(() => {
    const r = players.map((p, i) => ({ p, i, res: (results[i] ?? null) as StageResult | null }));
    const ranked = [...r].sort((a, b) => (b.res?.total ?? 0) - (a.res?.total ?? 0));
    // podium order: winner in the middle when 2+
    const order = ranked.length >= 2 ? [ranked[1], ranked[0], ...ranked.slice(2)] : ranked;
    return { ranked, order };
  }, [players, results]);

  const h = entry.song.header;
  const winner = rows.ranked[0];
  const multi = players.length > 1;
  const tie = multi && rows.ranked[0]?.res?.total === rows.ranked[1]?.res?.total;
  const headline = !winner
    ? "Results"
    : multi
      ? tie
        ? "It's a tie!"
        : `${winner.p.name} takes it!`
      : (winner.res?.total ?? 0) >= 7510
        ? `Amazing, ${winner.p.name}!`
        : (winner.res?.total ?? 0) >= 4010
          ? `Nice one, ${winner.p.name}!`
          : `Good effort, ${winner.p.name}!`;

  return (
    <div className="krs-wrap">
      <div className="krs-bg" />
      <header className="krs-head">
        <div className="krs-kicker">
          {results.some((r) => (r as StageResult)?.stage?.practice) ? "PRACTICE (NOT SAVED)" : "RESULTS"} · {h.title} — {h.artist}
        </div>
        <h1 className="krs-title">{headline}</h1>
      </header>
      <main className={"krs-podium" + (multi ? " krs-multi" : "")}>
        {rows.order.map(({ p, i, res }) => {
          const rank = rows.ranked.findIndex((x) => x.i === i);
          const total = res?.total ?? 0;
          const stars = Math.round((total / 10000) * 5 * 2) / 2;
          const lines = res?.lines ?? [];
          const perfect = lines.filter((l) => l.rating === "perfect").length;
          const st = res?.stage;
          const delay = 500 + rank * 250;
          return (
            <section key={i} className={"krs-col" + (rank === 0 ? " krs-win" : "")} style={{ ["--pc" as any]: p.color, animationDelay: `${rank * 150}ms` }}>
              <div className="krs-name">{p.name}</div>
              <div className="krs-rating">{ratingTitle ? ratingTitle(total) : " "}</div>
              <div className="krs-block">
                {multi && <div className="krs-rank">{rank === 0 && !tie ? "1st" : rank === 0 ? "1st" : `${rank + 1}${rank === 1 ? "nd" : rank === 2 ? "rd" : "th"}`}</div>}
                <div className="krs-score">
                  <CountUp value={total} delay={delay} />
                </div>
                <Stars value={stars} delay={delay + 2200} />
                <div className="krs-chips">
                  <span className="krs-chip">
                    <b>{res?.maxCombo ?? 0}</b> max combo
                  </span>
                  <span className="krs-chip">
                    <b>{perfect}</b> perfect {perfect === 1 ? "line" : "lines"}
                  </span>
                  {st && st.goldenTotal > 0 && (
                    <span className="krs-chip krs-chip-gold">
                      <b>
                        {st.goldenHit}/{st.goldenTotal}
                      </b>{" "}
                      golden
                    </span>
                  )}
                </div>
                {lines.length > 0 && (
                  <div className="krs-lines" aria-label="Accuracy per line">
                    {lines.map((l, k) => (
                      <i
                        key={k}
                        title={`Line ${l.lineIndex + 1}: ${l.rating}`}
                        style={{
                          height: `${Math.max(8, Math.round(l.perfection * 100))}%`,
                          background: RATING_COLOR[l.rating] ?? "#555",
                          animationDelay: `${delay + 300 + k * 35}ms`,
                        }}
                      />
                    ))}
                  </div>
                )}
                {lines.length > 0 && (
                  <div className="krs-legend" aria-hidden="true">
                    {(["perfect", "great", "good", "ok", "miss"] as LineRating[]).map((r) => (
                      <span key={r}>
                        <i style={{ background: RATING_COLOR[r] }} />
                        {r === "ok" ? "OK" : r[0].toUpperCase() + r.slice(1)}
                      </span>
                    ))}
                  </div>
                )}
                <div className="krs-breakdown">
                  Notes {Math.round(res?.notes ?? 0).toLocaleString("en-US")} · Line bonus {Math.round(res?.lineBonus ?? 0).toLocaleString("en-US")}
                </div>
              </div>
            </section>
          );
        })}
      </main>
      <footer className="krs-foot">
        <button className={"krs-continue" + (ready ? " krs-ready" : "")} onClick={() => onContinue()} autoFocus>
          Continue <span className="krs-key">Enter</span>
        </button>
      </footer>
    </div>
  );
}
