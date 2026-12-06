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
import { Badges, useTonight } from "./AchievementsUI";
import { AwardsShow } from "./AwardsShow";
import type { AchId } from "./achievements";
import "./party.css";
import "./modes.css";
import { useT, fmtNumber } from "../i18n";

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
  const t = useT();
  const tonight = useTonight();
  const awardsOpen = useParty((s) => s.awardsOpen);
  const setAwardsOpen = useParty((s) => s.setAwardsOpen);
  const tournament = useParty((s) => s.tournament);

  return (
    <div className="screen board">
      <div className="screen__head">
        <div className="screen__title">
          <span className="eyebrow eyebrow--gold">{final ? t("board.wrap") : t("lobby.nightBoard")}</span>
          <h1>{final ? t("board.champions") : t("board.howItGoes")}</h1>
          {last && !final && (
            <p className="lede">
              {t("board.justSung")} <b>{last.title}</b> ·{" "}
              {last.perfs.map((p, i) => (
                <span key={i} style={{ color: p.color }}>
                  {i > 0 && <span className="muted"> · </span>}
                  {p.name} {fmtNumber(p.total)}
                </span>
              ))}
            </p>
          )}
        </div>
        <div className="row">
          {history.length > 0 && (
            <Button variant={final ? "gold" : "ghost"} size={final ? "xl" : "md"} icon={<IconTrophy />} autoFocusNav={final} onClick={() => setAwardsOpen(true)}>
              {t("party.endNight")}
            </Button>
          )}
          {tournament && !final ? (
            <Button variant="primary" size="xl" icon={<IconTrophy />} autoFocusNav onClick={() => replace({ name: "nextUp" })}>
              {t("party.tour.title")}
            </Button>
          ) : mode === "wheel" && !final && players.length > 0 ? (
            <Button variant="gold" size="xl" autoFocusNav onClick={() => setWheel(true)}>
              {t("mode.spinWheel")}
            </Button>
          ) : head && headEntry ? (
            <Button variant="primary" size="xl" icon={<IconPlay />} autoFocusNav={!final} onClick={partyNextUp}>
              {t("board.nextSong", { title: headEntry.song.header.title })}
            </Button>
          ) : (
            <Button variant="primary" size="lg" autoFocusNav={!final} onClick={() => replace({ name: "party" })}>
              {t("board.queueMore")}
            </Button>
          )}
          <Button variant="ghost" icon={<IconBack />} onClick={() => (stackDepth > 2 ? back() : replace({ name: "party" }))}>
            {t("next.lobby")}
          </Button>
        </div>
      </div>

      {last && !final && <RoundBanner item={last} />}
      {tt.rounds > 0 && (
        <div className="teamboard" aria-label={t("lobby.teamTotals")}>
          {TEAM_IDS.map((id, i) => {
            const lead = tt.total[id] > tt.total[id === "A" ? "B" : "A"];
            return (
              <div key={id} className={"teamboard__team" + (lead ? " is-lead" : "")} style={{ ["--tc" as string]: TEAMS[id].color }}>
                <span className="teamboard__name">{TEAMS[id].name}</span>
                <span className="teamboard__pts">{fmtNumber(tt.total[id])}</span>
                <span className="muted">
                  {t("board.roundsWon", { wins: tt.wins[id], count: tt.rounds })}
                </span>
                {i === 0 && <span className="teamboard__vs">{t("common.vs").toUpperCase()}</span>}
              </div>
            );
          })}
        </div>
      )}
      {rows.length === 0 ? (
        <div className="empty">
          <IconTrophy size="4rem" />
          <h2>{t("board.noScores")}</h2>
          <p>{t("board.noScoresBody")}</p>
        </div>
      ) : (
        <>
          <div className="podium">
            {podium.map((r, i) =>
              r ? <PodiumStep key={r.playerId} row={r} place={i === 1 ? 1 : i === 0 ? 2 : 3} tonight={tonight} /> : <div key={i} className="podium__spacer" />,
            )}
          </div>
          {rows.length > 3 && (
            <ol className="board__rest" start={4}>
              {rows.slice(3).map((r, i) => (
                <li key={r.playerId} className="board__row" style={{ ["--c" as string]: r.color }}>
                  <span className="board__rank">{i + 4}</span>
                  <Avatar name={r.name} color={r.color} size="sm" />
                  <span className="board__name">{r.name}</span>
                  <Badges playerId={r.playerId} name={r.name} tonight={tonight} max={4} />
                  <span className="muted">
                    {t("common.songs", { count: r.songs })} · {t("sheet.best", { score: fmtNumber(r.best) })}
                  </span>
                  <span className="board__pts">{fmtNumber(r.total)}</span>
                </li>
              ))}
            </ol>
          )}
          {stats.length > 0 && (stats.length > 1 || stats[0].mode !== "classic") && (
            <div className="modestats" aria-label={t("board.modesPlayed")}>
              {stats.map((m) => {
                const info = modeInfo(m.mode);
                return (
                  <div key={m.mode} className="modestat" style={{ ["--mc" as string]: info.color }}>
                    <ModeArt mode={m.mode} size="2.4rem" />
                    <span className="modestat__main">
                      <b>{m.mode === "race" ? t("mode.raceName", { n: "N" }) : info.name}</b>
                      <span className="muted">
                        {t("common.songs", { count: m.songs })}
                        {m.best && (
                          <>
                            {` · ${t("board.best")} `}
                            <span style={{ color: m.best.color }}>{m.best.name}</span> {fmtNumber(m.best.total)}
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
              {t("board.upNext")} <b>{headEntry.song.header.title}</b> {t("board.with")} {playerSetupsFor(head, players).map((p) => p.name).join(head.mode === "duel" ? ` ${t("common.vs")} ` : " & ")}
            </p>
          )}
        </>
      )}
      <SongWheel open={wheel} onClose={() => setWheel(false)} onPicked={() => replace({ name: "nextUp" })} />
      {awardsOpen && <AwardsShow onClose={() => setAwardsOpen(false)} />}
    </div>
  );
}

function RoundBanner({ item }: { item: import("../state/party").HistoryItem }) {
  const t = useT();
  if (item.target) {
    return item.winner ? (
      <div className="roundbanner roundbanner--win" style={{ ["--tc" as string]: item.winner.color }} role="status">
        <IconTrophy size="2.4rem" />
        <span>
          <b>{item.winner.name}</b> {t("board.wonRace", { n: fmtNumber(item.target) })}
        </span>
      </div>
    ) : (
      <div className="roundbanner" role="status">
        <span>{t("board.nobodyReached", { n: fmtNumber(item.target), race: raceName(item.target) })}</span>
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
              <b>{w.name}</b> {t("board.takesRound")}
            </>
          ) : (
            t("board.draw")
          )}{" "}
          <span className="muted">
            · {TEAMS.A.name} {fmtNumber(a)} · {TEAMS.B.name} {fmtNumber(b)}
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
          {t("board.blindBonus", { bonus: item.blindBonus })} <b>+{fmtNumber(bonus)}</b> {t("board.blindBonusPost")}
        </span>
      </div>
    );
  }
  return null;
}

function PodiumStep({ row, place, tonight }: { row: LeaderRow; place: 1 | 2 | 3; tonight: Map<string, AchId[]> }) {
  const t = useT();
  return (
    <div className={cx("podium__step", `podium__step--${place}`)} style={{ ["--c" as string]: row.color }}>
      {place === 1 && (
        <div className="podium__crown" aria-label="MVP">
          <IconTrophy size="2.2rem" /> MVP
        </div>
      )}
      <Avatar name={row.name} color={row.color} size="lg" />
      <div className="podium__name">{row.name}</div>
      <Badges playerId={row.playerId} name={row.name} tonight={tonight} />
      <div className="podium__pts">{fmtNumber(row.total)}</div>
      <div className="podium__meta">
        {t("common.songs", { count: row.songs })} · {t("sheet.best", { score: fmtNumber(row.best) })}
        <br />
        <span className="podium__title">{ratingTitle(row.best)}</span>
      </div>
      {row.bestLine && (
        <blockquote className="podium__line">
          <IconStar /> {t("board.quote", { text: row.bestLine.text })}<small>{t("board.bestLine", { song: row.bestLine.song })}</small>
        </blockquote>
      )}
      <div className="podium__block">
        <span>{place}</span>
      </div>
    </div>
  );
}
