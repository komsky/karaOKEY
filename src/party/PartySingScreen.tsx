import { useMemo, useState } from "react";
import type { SongEntry } from "../chart/types";
import type { ScoreState } from "../score/types";
import { SingScreen, type PlayerSetup } from "../ui/deps";
import type { StageProgress } from "../stage";
import { useParty, type PartyPlayer } from "../state/party";
import { IconTrophy } from "../ui/Icons";
import { GuestReactions } from "../ui/guests";
import {
  TEAMS,
  TEAM_IDS,
  blindLines,
  blindWindows,
  buildTurns,
  micMoment,
  modeInfo,
  raceName,
  raceWinner,
  teamScores,
  usesTeams,
  type Contender,
  type RoundRules,
  type TeamId,
  type TeamLineup,
  type Turn,
} from "./logic";
import "./modes.css";

interface Props {
  entry: SongEntry;
  players: PlayerSetup[];
  onFinish(results: ScoreState[]): void;
  onQuit(): void;
  practice?: boolean;
}

/**
 * Party wrapper around the stage: passes the round's rules to SingScreen (hidden notes, early finish)
 * and draws the party layer on top: team scoreboard + "Pass the mic" banners, blind-section cues,
 * race bars and the victory card. Classic and wheel rounds render the plain stage.
 */
export function PartySingScreen({ entry, players, onFinish, onQuit, practice }: Props) {
  const rules = useParty((s) => s.current?.rules);
  const roster = useParty((s) => s.players);
  const [prog, setProg] = useState<StageProgress | null>(null);
  const [won, setWon] = useState<Contender | null>(null);

  const lines = useMemo(() => {
    const track = entry.song.tracks[players[0]?.trackIndex ?? 0] ?? entry.song.tracks[0];
    return track?.lines ?? [];
  }, [entry, players]);
  const teams = rules && usesTeams(rules) ? rules.teams! : undefined;
  const turns = useMemo(() => (teams && rules ? buildTurns(lines, teams, rules.linesPerTurn, rules.mics) : []), [lines, teams, rules]);
  const blind = useMemo(() => (rules?.blind ? blindLines(lines.length, rules.blind.scope, rules.blind.seed) : undefined), [lines, rules]);
  const windows = useMemo(() => (blind && rules?.blind?.scope === "sections" ? blindWindows(lines, blind) : undefined), [blind, lines, rules]);

  const t = prog?.time ?? -1;
  const results = prog?.results ?? [];
  const scores = useMemo(() => (teams ? teamScores(results.map((r) => ({ total: r.total, lines: r.lines })), turns, teams) : undefined), [results, turns, teams]);

  // race: contenders are teams, or the singers on the mics
  const contenders: Contender[] = useMemo(() => {
    if (!rules?.target) return [];
    if (teams && scores) return TEAM_IDS.filter((id) => teams[id].length).map((id) => ({ id, name: TEAMS[id].name, color: TEAMS[id].color, score: scores.team[id] }));
    return players.map((p, i) => ({ id: String(i), name: p.name, color: p.color, score: Math.round(results[i]?.total ?? 0) }));
  }, [rules, teams, scores, players, results]);
  if (rules?.target && !won) {
    const w = raceWinner(contenders, rules.target);
    if (w) setWon(w);
  }

  const now = useMemo(() => (teams ? micsNow(turns, rules?.mics === 2 ? 2 : 1, t, roster) : []), [teams, turns, rules, t, roster]);
  const hideNotes = rules?.blind ? (rules.blind.scope === "song" ? true : windows) : undefined;

  return (
    <>
      <SingScreen entry={entry} players={players} onFinish={onFinish} onQuit={onQuit} practice={practice} hideNotes={hideNotes} onProgress={rules && rules.mode !== "classic" && rules.mode !== "wheel" ? setProg : undefined} finishNow={!!won} />
      {rules && rules.mode !== "classic" && rules.mode !== "wheel" && (
        <div className="pl" data-party-mode={rules.mode} aria-live="polite">
          <ModeChip rules={rules} />
          {teams && scores && !won && <TeamBar team={scores.team} lineup={teams} now={now} race={rules.target} />}
          {teams && !won && (prog ? <PassBanner now={now} /> : <FirstUp now={now} />)}
          {rules.blind && <BlindCue windows={windows} whole={rules.blind.scope === "song"} t={t} />}
          {rules.target && !teams && !won && <RaceBars contenders={contenders} target={rules.target} />}
          {won && <Victory winner={won} target={rules.target!} />}
        </div>
      )}
      <GuestReactions />
    </>
  );
}

function ModeChip({ rules }: { rules: RoundRules }) {
  const m = modeInfo(rules.mode);
  const label = rules.mode === "race" ? raceName(rules.target ?? 5000) : rules.mode === "blind" ? `Blind round ×${rules.blind?.bonus ?? 1.5}` : m.name;
  return (
    <div className="pl-chip" style={{ ["--mc" as string]: m.color }}>
      {label}
    </div>
  );
}

interface MicNow {
  team: TeamId;
  player?: PartyPlayer;
  next?: PartyPlayer;
  nextTeam?: TeamId;
  inSec?: number;
}

function micsNow(turns: Turn[], mics: number, t: number, roster: PartyPlayer[]): MicNow[] {
  const who = (id?: string) => roster.find((p) => p.id === id);
  const out: MicNow[] = [];
  for (let mic = 0; mic < mics; mic++) {
    const mm = micMoment(turns, mic, t);
    if (!mm.current) continue;
    out.push({ team: mm.current.team, player: who(mm.current.playerId), next: mm.next && who(mm.next.playerId), nextTeam: mm.next?.team, inSec: mm.inSec });
  }
  return out;
}

function TeamBar({ team, lineup, now, race }: { team: Record<TeamId, number>; lineup: TeamLineup; now: MicNow[]; race?: number }) {
  return (
    <div className="pl-teams" role="group" aria-label="Team scores">
      {TEAM_IDS.map((id) => {
        if (!lineup[id].length) return null;
        const m = now.find((x) => x.team === id);
        return (
          <div key={id} className={"pl-team" + (m ? " is-singing" : "")} style={{ ["--tc" as string]: TEAMS[id].color }} data-team={id}>
            <span className="pl-team__name">{TEAMS[id].name}</span>
            <span className="pl-team__pts">{team[id].toLocaleString("en-US")}</span>
            {race ? (
              <span className="pl-team__race" aria-hidden="true">
                <span style={{ transform: `scaleX(${Math.min(1, team[id] / race)})` }} />
              </span>
            ) : null}
            <span className="pl-team__who">{m?.player ? <>On the mic: <b>{m.player.name}</b></> : "Waiting for the mic"}</span>
          </div>
        );
      })}
    </div>
  );
}

function PassBanner({ now }: { now: MicNow[] }) {
  const passes = now.filter((m) => m.next);
  if (!passes.length) return null;
  const inSec = Math.min(...passes.map((p) => p.inSec ?? 0));
  const key = passes.map((p) => p.next!.id).join();
  return (
    <div key={key} className="pl-pass" role="status" style={{ ["--tc" as string]: TEAMS[passes[0].nextTeam!].color }}>
      <span className="pl-pass__count" aria-hidden="true">
        {Math.max(1, Math.ceil(inSec))}
      </span>
      <span className="pl-pass__text">
        <span className="pl-pass__kicker">{passes.length > 1 ? "Pass the mics to" : "Pass the mic to"}</span>
        <span className="pl-pass__names">
          {passes.map((p, i) => (
            <span key={p.next!.id} style={{ color: TEAMS[p.nextTeam!].color }}>
              {i > 0 && <span className="pl-pass__amp"> &amp; </span>}
              {p.next!.name}
            </span>
          ))}
          !
        </span>
      </span>
    </div>
  );
}

function FirstUp({ now }: { now: MicNow[] }) {
  const p = now.filter((m) => m.player);
  if (!p.length) return null;
  return (
    <div className="pl-pass pl-pass--first" role="status" style={{ ["--tc" as string]: TEAMS[p[0].team].color }}>
      <span className="pl-pass__text">
        <span className="pl-pass__kicker">First on the mic</span>
        <span className="pl-pass__names">
          {p.map((m, i) => (
            <span key={m.player!.id} style={{ color: TEAMS[m.team].color }}>
              {i > 0 && <span className="pl-pass__amp"> &amp; </span>}
              {m.player!.name}
            </span>
          ))}
        </span>
      </span>
    </div>
  );
}

function BlindCue({ windows, whole, t }: { windows?: { start: number; end: number }[]; whole: boolean; t: number }) {
  const inside = whole || windows?.find((w) => t >= w.start && t < w.end);
  const soon = !inside && windows?.find((w) => t >= w.start - 2.5 && t < w.start);
  if (inside)
    return (
      <div className="pl-blind is-on" role="status">
        <span className="pl-blind__big">Blind</span>
        <span className="pl-blind__small">Notes hidden · sing from memory</span>
      </div>
    );
  if (soon)
    return (
      <div className="pl-blind is-soon" role="status">
        <span className="pl-blind__big">{Math.max(1, Math.ceil(soon.start - t))}</span>
        <span className="pl-blind__small">Lights out…</span>
      </div>
    );
  return null;
}

function RaceBars({ contenders, target }: { contenders: Contender[]; target: number }) {
  return (
    <div className="pl-race" role="group" aria-label={`Race to ${target}`}>
      {contenders.map((c) => (
        <div key={c.id} className="pl-race__row" style={{ ["--tc" as string]: c.color }}>
          <span className="pl-race__name">{c.name}</span>
          <span className="pl-race__bar">
            <span style={{ transform: `scaleX(${Math.min(1, c.score / target)})` }} />
          </span>
          <span className="pl-race__pts">{c.score.toLocaleString("en-US")}</span>
        </div>
      ))}
      <span className="pl-race__flag">
        <IconTrophy /> {target.toLocaleString("en-US")}
      </span>
    </div>
  );
}

function Victory({ winner, target }: { winner: Contender; target: number }) {
  return (
    <div className="pl-win" role="alert" style={{ ["--tc" as string]: winner.color }}>
      <div className="pl-win__rays" aria-hidden="true" />
      <div className="pl-win__card">
        <IconTrophy size="7vmin" />
        <span className="pl-win__kicker">{raceName(target)}</span>
        <span className="pl-win__name">{winner.name}</span>
        <span className="pl-win__pts">{winner.score.toLocaleString("en-US")} points · wins the race!</span>
      </div>
      <div className="pl-win__confetti" aria-hidden="true">
        {Array.from({ length: 28 }, (_, i) => (
          <i key={i} style={{ ["--i" as string]: i, ["--x" as string]: `${(i * 37) % 100}%`, ["--cc" as string]: ["#FF3D8B", "#3DE0FF", "#FFC53D", "#7CF0A9"][i % 4] }} />
        ))}
      </div>
    </div>
  );
}
