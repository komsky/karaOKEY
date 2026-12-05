import { useMemo } from "react";
import { useParty, leaderboard, playerSetupsFor, type LeaderRow } from "../state/party";
import { useLibraryStore } from "../state/library";
import { useRouter } from "../state/router";
import { partyNextUp } from "../state/flow";
import { ratingTitle } from "../ui/deps";
import { Avatar, Button, cx } from "../ui/components";
import { IconPlay, IconStar, IconTrophy, IconBack } from "../ui/Icons";
import "./party.css";

export function LeaderboardScreen({ final }: { final?: boolean }) {
  const history = useParty((s) => s.history);
  const queue = useParty((s) => s.queue);
  const players = useParty((s) => s.players);
  const songs = useLibraryStore((s) => s.songs);
  const replace = useRouter((s) => s.replace);
  const back = useRouter((s) => s.back);
  const stackDepth = useRouter((s) => s.stack.length);
  const rows = useMemo(() => leaderboard(history), [history]);
  const last = history[history.length - 1];
  const head = queue[0];
  const headEntry = head && songs.find((e) => e.id === head.songId);
  const podium = [rows[1], rows[0], rows[2]];

  return (
    <div className="screen board">
      <div className="screen__head">
        <div className="screen__title">
          <span className="eyebrow eyebrow--gold">{final ? "That's a wrap" : "Night leaderboard"}</span>
          <h1>{final ? "Tonight's champions" : "How the night is going"}</h1>
          {last && !final && (
            <p className="lede">
              Just sung: <b>{last.title}</b> ·{" "}
              {last.perfs.map((p, i) => (
                <span key={i} style={{ color: p.color }}>
                  {i > 0 && <span className="muted"> · </span>}
                  {p.name} {p.total.toLocaleString()}
                </span>
              ))}
            </p>
          )}
        </div>
        <div className="row">
          {head && headEntry ? (
            <Button variant="primary" size="xl" icon={<IconPlay />} autoFocusNav onClick={partyNextUp}>
              Next: {headEntry.song.header.title}
            </Button>
          ) : (
            <Button variant="primary" size="lg" autoFocusNav onClick={() => replace({ name: "party" })}>
              Queue more songs
            </Button>
          )}
          <Button variant="ghost" icon={<IconBack />} onClick={() => (stackDepth > 2 ? back() : replace({ name: "party" }))}>
            Lobby
          </Button>
        </div>
      </div>

      {rows.length === 0 ? (
        <div className="empty">
          <IconTrophy size="4rem" />
          <h2>No scores yet</h2>
          <p>Sing a song in party mode to get on the board.</p>
        </div>
      ) : (
        <>
          <div className="podium">
            {podium.map((r, i) =>
              r ? <PodiumStep key={r.playerId} row={r} place={i === 1 ? 1 : i === 0 ? 2 : 3} /> : <div key={i} className="podium__spacer" />,
            )}
          </div>
          {rows.length > 3 && (
            <ol className="board__rest" start={4}>
              {rows.slice(3).map((r, i) => (
                <li key={r.playerId} className="board__row" style={{ ["--c" as string]: r.color }}>
                  <span className="board__rank">{i + 4}</span>
                  <Avatar name={r.name} color={r.color} size="sm" />
                  <span className="board__name">{r.name}</span>
                  <span className="muted">
                    {r.songs} {r.songs === 1 ? "song" : "songs"} · best {r.best.toLocaleString()}
                  </span>
                  <span className="board__pts">{r.total.toLocaleString()}</span>
                </li>
              ))}
            </ol>
          )}
          {head && headEntry && (
            <p className="muted board__upnext">
              Up next: <b>{headEntry.song.header.title}</b> with {playerSetupsFor(head, players).map((p) => p.name).join(head.mode === "duel" ? " vs " : " & ")}
            </p>
          )}
        </>
      )}
    </div>
  );
}

function PodiumStep({ row, place }: { row: LeaderRow; place: 1 | 2 | 3 }) {
  return (
    <div className={cx("podium__step", `podium__step--${place}`)} style={{ ["--c" as string]: row.color }}>
      {place === 1 && (
        <div className="podium__crown" aria-label="MVP">
          <IconTrophy size="2.2rem" /> MVP
        </div>
      )}
      <Avatar name={row.name} color={row.color} size="lg" />
      <div className="podium__name">{row.name}</div>
      <div className="podium__pts">{row.total.toLocaleString()}</div>
      <div className="podium__meta">
        {row.songs} {row.songs === 1 ? "song" : "songs"} · best {row.best.toLocaleString()}
        <br />
        <span className="podium__title">{ratingTitle(row.best)}</span>
      </div>
      {row.bestLine && (
        <blockquote className="podium__line">
          <IconStar /> "{row.bestLine.text}"<small>best line · {row.bestLine.song}</small>
        </blockquote>
      )}
      <div className="podium__block">
        <span>{place}</span>
      </div>
    </div>
  );
}
