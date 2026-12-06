import type { HighScore } from "../state/scores";
import { starsFor } from "../state/scores";
import { IconStar } from "./Icons";
import "./scores.css";

const DIFF_LABEL: Record<string, string> = { easy: "Easy", normal: "Normal", hard: "Hard" };

export function fmtScore(n: number) {
  return Math.round(n).toLocaleString("en-US");
}

function fmtDate(at: number) {
  if (!at) return "";
  const d = new Date(at);
  const today = new Date();
  if (d.toDateString() === today.toDateString()) return "Today";
  return d.toLocaleDateString(undefined, { day: "numeric", month: "short", year: d.getFullYear() === today.getFullYear() ? undefined : "numeric" });
}

/** 0..5 stars with halves. */
export function Stars({ score, size = "0.9em" }: { score: number; size?: string }) {
  const s = starsFor(score);
  return (
    <span className="hs-stars" aria-label={`${s} of 5 stars`} role="img">
      {[0, 1, 2, 3, 4].map((i) => (
        <span key={i} className={"hs-star" + (s >= i + 1 ? " is-full" : "")}>
          <IconStar size={size} />
          {s >= i + 0.5 && s < i + 1 && (
            <span className="hs-star__half">
              <IconStar size={size} />
            </span>
          )}
        </span>
      ))}
    </span>
  );
}

/** Small best-score pill for song cards. */
export function BestBadge({ score }: { score: number }) {
  return (
    <span className="hs-badge" data-testid="card-best-score" title={`Best score ${fmtScore(score)}`}>
      <Stars score={score} size="0.78em" />
      <b>{fmtScore(score)}</b>
    </span>
  );
}

/** Top-5 table for the song sheet. */
export function HighScoreTable({ scores }: { scores: HighScore[] }) {
  if (!scores.length)
    return (
      <div className="hs-empty muted" data-testid="sheet-highscores-empty">
        No scores yet. Sing it to claim the top spot.
      </div>
    );
  return (
    <ol className="hs-table" data-testid="sheet-highscores" aria-label="High scores">
      {scores.map((s, i) => (
        <li key={i} className={"hs-table__row" + (i === 0 ? " is-top" : "")} data-testid="highscore-row">
          <span className="hs-table__rank">{i + 1}</span>
          <span className="hs-table__name">{s.name}</span>
          <span className="hs-table__diff">{DIFF_LABEL[s.difficulty] ?? s.difficulty}</span>
          <span className="hs-table__date">{fmtDate(s.at)}</span>
          <span className="hs-table__score">{fmtScore(s.score)}</span>
        </li>
      ))}
    </ol>
  );
}
