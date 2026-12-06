import { useMemo, useState } from "react";
import { useParty, leaderboard, playerSetupsFor, type LeaderRow } from "../state/party";
import { useLibraryStore } from "../state/library";
import { useRouter } from "../state/router";
import { partyNextUp } from "../state/flow";
import { ratingTitle } from "../ui/deps";
import { Avatar, Button, cx } from "../ui/components";
import { IconPlay, IconStar, IconTrophy, IconBack } from "../ui/Icons";
import { ModeArt } from "./ModePicker";
import { SongWheel } from "./SongWheel";
import { TEAMS, TEAM_IDS, modeInfo, modeStats, raceName, teamTotals } from "./logic";
import "./party.css";
import "./modes.css";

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
  const mode = useParty((s) => s.mode);
  const [wheel, setWheel] = useState(false);
  const stats = useMemo(() => modeStats(history), [history]);
  const tt = useMemo(() => teamTotals(history), [history]);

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
          {mode === "wheel" && !final && players.length > 0 ? (
            <Button variant="gold" size="xl" autoFocusNav onClick={() => setWheel(true)}>
              Spin the wheel
            </Button>
          ) : head && headEntry ? (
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

      {last && !final && <RoundBanner item={last} />}
      {tt.rounds > 0 && (
        <div className="teamboard" aria-label="Team totals">
          {TEAM_IDS.map((id, i) => {
            const lead = tt.total[id] > tt.total[id === "A" ? "B" : "A"];
            return (
              <div key={id} className={"teamboard__team" + (lead ? " is-lead" : "")} style={{ ["--tc" as string]: TEAMS[id].color }}>
                <span className="teamboard__name">{TEAMS[id].name}</span>
                <span className="teamboard__pts">{tt.total[id].toLocaleString("en-US")}</span>
                <span className="muted">
                  {tt.wins[id]} of {tt.rounds} {tt.rounds === 1 ? "round" : "rounds"} won
                </span>
                {i === 0 && <span className="teamboard__vs">VS</span>}
              </div>
            );
          })}
        </div>
      )}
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
          {stats.length > 0 && (stats.length > 1 || stats[0].mode !== "classic") && (
            <div className="modestats" aria-label="Modes played tonight">
              {stats.map((m) => {
                const info = modeInfo(m.mode);
                return (
                  <div key={m.mode} className="modestat" style={{ ["--mc" as string]: info.color }}>
                    <ModeArt mode={m.mode} size="2.4rem" />
                    <span className="modestat__main">
                      <b>{m.mode === "race" ? "First to N" : info.name}</b>
                      <span className="muted">
                        {m.songs} {m.songs === 1 ? "song" : "songs"}
                        {m.best && (
                          <>
                            {" · best "}
                            <span style={{ color: m.best.color }}>{m.best.name}</span> {m.best.total.toLocaleString("en-US")}
                          </>
                        )}
                      </span>
                    </span>
                  </div>
                );
              })}
            </div>
          )}
          {head && headEntry && (
            <p className="muted board__upnext">
              Up next: <b>{headEntry.song.header.title}</b> with {playerSetupsFor(head, players).map((p) => p.name).join(head.mode === "duel" ? " vs " : " & ")}
            </p>
          )}
        </>
      )}
      <SongWheel open={wheel} onClose={() => setWheel(false)} onPicked={() => replace({ name: "nextUp" })} />
    </div>
  );
}

function RoundBanner({ item }: { item: import("../state/party").HistoryItem }) {
  if (item.target) {
    return item.winner ? (
      <div className="roundbanner roundbanner--win" style={{ ["--tc" as string]: item.winner.color }} role="status">
        <IconTrophy size="2.4rem" />
        <span>
          <b>{item.winner.name}</b> won the race to {item.target.toLocaleString("en-US")}!
        </span>
      </div>
    ) : (
      <div className="roundbanner" role="status">
        <span>Nobody reached {item.target.toLocaleString("en-US")} this time. {raceName(item.target)} again?</span>
      </div>
    );
  }
  if (item.teams) {
    const a = item.teams.A, b = item.teams.B;
    const w = a === b ? null : a > b ? TEAMS.A : TEAMS.B;
    return (
      <div className="roundbanner" style={w ? { ["--tc" as string]: w.color } : undefined} role="status">
        <span>
          {w ? (
            <>
              <b>{w.name}</b> takes the round
            </>
          ) : (
            "A draw!"
          )}{" "}
          <span className="muted">
            · {TEAMS.A.name} {a.toLocaleString("en-US")} · {TEAMS.B.name} {b.toLocaleString("en-US")}
          </span>
        </span>
      </div>
    );
  }
  if (item.blindBonus) {
    const bonus = item.perfs.reduce((s, p) => s + (p.total - (p.raw ?? p.total)), 0);
    return (
      <div className="roundbanner" style={{ ["--tc" as string]: "#3DE0FF" }} role="status">
        <span>
          Blind bonus ×{item.blindBonus}: <b>+{bonus.toLocaleString("en-US")}</b> points for singing in the dark
        </span>
      </div>
    );
  }
  return null;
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
