import type { SongEntry } from "../chart/types";
import type { ScoreState } from "../score/types";
import type { PlayerSetup } from "./deps";
import { useLastRun } from "../state/scores";
import { IconTrophy } from "./Icons";
import "./scores.css";

const ordinal = (n: number) => ["", "1st", "2nd", "3rd", "4th", "5th"][n] ?? `${n}th`;

/**
 * Overlay on the results screen: "New high score!" or this run's place in the song's top 5.
 * Practice runs show nothing (the results kicker already says "practice, not saved").
 */
export function HighScoreBanner({ entry, players, results }: { entry: SongEntry; players: PlayerSetup[]; results: ScoreState[] }) {
  const run = useLastRun((s) => (s.run?.results === results ? s.run : undefined));
  if (!run || run.practice || !run.outcomes) return null;
  const rows = run.outcomes
    .map((o, i) => (o && o.rank ? { o, p: players[i] } : null))
    .filter((x): x is NonNullable<typeof x> => !!x);
  if (!rows.length) return null;
  return (
    <aside className="hs-banner" data-testid="results-highscore" aria-live="polite" aria-label={`High scores for ${entry.song.header.title}`}>
      {rows.map(({ o, p }) => (
        <div key={p.name + o.score} className={"hs-banner__row" + (o.newBest ? " is-best" : "")} style={{ ["--pc" as string]: p.color }}>
          <IconTrophy size="1.3em" />
          <div>
            <div className="hs-banner__title" data-testid={o.newBest ? "results-new-highscore" : "results-highscore-rank"}>
              {o.newBest ? "New high score!" : `${ordinal(o.rank!)} best on this song`}
            </div>
            <div className="hs-banner__sub">
              {players.length > 1 ? `${p.name} · ` : ""}
              {o.newBest && o.previousBest !== undefined ? `beat ${o.previousBest.toLocaleString("en-US")}` : `#${o.rank} of 5`}
            </div>
          </div>
        </div>
      ))}
    </aside>
  );
}
