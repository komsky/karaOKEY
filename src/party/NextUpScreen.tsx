import { useParty, playerSetupsFor, rulesOf, type PartyPlayer, type RoundRules } from "../state/party";
import { useLibraryStore, fmtDuration, songDuration } from "../state/library";
import { useRouter } from "../state/router";
import { partyStartHead } from "../state/flow";
import { Avatar, Badge, Button } from "../ui/components";
import { Cover, useCoverUrl } from "../ui/Cover";
import { StatusBadge } from "../ui/SongCard";
import { IconMic, IconBack } from "../ui/Icons";
import { ModeArt } from "./ModePicker";
import { TEAMS, TEAM_IDS, modeInfo, raceName, usesTeams } from "./logic";
import { TournamentScreen } from "./TournamentScreen";
import "./party.css";
import "./modes.css";
import { useT, fmtNumber, type MsgKey } from "../i18n";

export function NextUpScreen() {
  const tournament = useParty((s) => s.tournament);
  const mode = useParty((s) => s.mode);
  const headIsMatch = useParty((s) => !!s.queue[0]?.match || !s.queue.length);
  // while a tournament runs the bracket replaces the Next-up card (other queued songs still get theirs)
  if (tournament && (mode === "tournament" || headIsMatch)) return <TournamentScreen />;
  return <NextUpCard />;
}

function NextUpCard() {
  const queue = useParty((s) => s.queue);
  const players = useParty((s) => s.players);
  const move = useParty((s) => s.move);
  const songs = useLibraryStore((s) => s.songs);
  const replace = useRouter((s) => s.replace);
  const head = queue[0];
  const entry = head && songs.find((e) => e.id === head.songId);
  const url = useCoverUrl(entry);
  const t = useT();

  if (!head || !entry) {
    return (
      <div className="screen">
        <div className="empty">
          <h2>{t("next.empty")}</h2>
          <Button variant="primary" autoFocusNav onClick={() => replace({ name: "party" })}>
            {t("next.backToLobby")}
          </Button>
        </div>
      </div>
    );
  }
  const rules = rulesOf(head);
  const teamRound = usesTeams(rules);
  const singers = playerSetupsFor(head, players, rules);
  const later = queue.slice(1, 4);

  return (
    <div className="nextup">
      <div className="nextup__bg" style={url ? { backgroundImage: `url("${url}")` } : undefined} />
      <div className="nextup__card">
        <div className="nextup__art">
          <Cover entry={entry} />
        </div>
        <div className="nextup__info">
          <span className="eyebrow eyebrow--gold">{t("next.title")}</span>
          <h1 className="nextup__title">{entry.song.header.title}</h1>
          <div className="nextup__artist">
            {entry.song.header.artist} · {fmtDuration(songDuration(entry))}
          </div>
          {rules.mode !== "classic" && <RulesLine rules={rules} />}
          {teamRound && rules.teams && <TeamsLineup rules={rules} players={players} />}
          {!teamRound && (
          <div className="nextup__singers">
            {singers.map((p, i) => (
              <div key={i} className="nextup__singer" style={{ ["--c" as string]: p.color }}>
                <Avatar name={p.name} color={p.color} size="lg" />
                <div>
                  <div className="nextup__name">{p.name}</div>
                  <div className="muted">
                    {t(`diff.${p.difficulty}` as MsgKey)}
                    {head.mode === "duet" ? ` · ${t("next.part", { n: i + 1 })}` : ""}
                  </div>
                </div>
                {i === 0 && singers.length > 1 && <span className="nextup__vs">{head.mode === "duel" ? t("common.vs").toUpperCase() : "&"}</span>}
              </div>
            ))}
          </div>
          )}
          <div className="row">
            <StatusBadge entry={entry} />
            {!teamRound && <Badge tone="gold">{head.mode === "solo" ? t("sing.solo") : head.mode === "duel" ? t("sheet.modeDuel") : t("common.duet")}</Badge>}
          </div>
          <div className="row nextup__actions">
            <Button variant="primary" size="xl" icon={<IconMic />} autoFocusNav onClick={partyStartHead}>
              {t("next.sing")}
            </Button>
            {queue.length > 1 && (
              <Button size="lg" onClick={() => move(head.id, 1)}>
                {t("next.swap")}
              </Button>
            )}
            <Button size="lg" variant="ghost" icon={<IconBack />} onClick={() => replace({ name: "party" })}>
              {t("next.lobby")}
            </Button>
          </div>
        </div>
      </div>
      {later.length > 0 && (
        <div className="nextup__later">
          <span className="muted">{t("next.then")}</span>
          {later.map((q) => {
            const e = songs.find((x) => x.id === q.songId);
            const ss = playerSetupsFor(q, players);
            return e ? (
              <span key={q.id} className="nextup__chip">
                <b>{e.song.header.title}</b> <span className="muted">{ss.map((s) => s.name).join(q.mode === "duel" ? ` ${t("common.vs")} ` : " & ")}</span>
              </span>
            ) : null;
          })}
        </div>
      )}
    </div>
  );
}

function RulesLine({ rules }: { rules: RoundRules }) {
  const t = useT();
  const m = modeInfo(rules.mode);
  const name = rules.mode === "race" ? raceName(rules.target ?? 5000) : m.name;
  const what =
    rules.mode === "passmic"
      ? `${rules.linesPerTurn === 1 ? t("next.passEveryLine") : t("next.passEveryN", { count: rules.linesPerTurn })} · ${rules.mics === 2 ? t("next.micPerTeam") : t("next.oneMic")}`
      : rules.mode === "blind"
        ? `${rules.blind?.scope === "song" ? t("next.blindSong") : t("next.blindSections")} · ${t("next.blindBonus", { bonus: rules.blind?.bonus ?? 1.5 })}`
        : rules.mode === "race"
          ? t(usesTeams(rules) ? "next.raceTeam" : "next.raceSomeone", { n: fmtNumber(rules.target ?? 5000) })
          : rules.mode === "wheel"
            ? t("next.byWheel")
            : m.tagline;
  return (
    <div className="rulesline" style={{ ["--mc" as string]: m.color }}>
      <ModeArt mode={rules.mode} size="2.6rem" />
      <span>
        <b>{name}</b>
        <span className="muted">{what}</span>
      </span>
    </div>
  );
}

function TeamsLineup({ rules, players }: { rules: RoundRules; players: PartyPlayer[] }) {
  const teams = rules.teams!;
  const tr = useT();
  const first = rules.mics === 2 ? undefined : players.find((p) => p.id === (teams.A[0] ?? teams.B[0]));
  return (
    <div className="lineup">
      {TEAM_IDS.map((t, i) => (
        <div key={t} className="lineup__team" style={{ ["--tc" as string]: TEAMS[t].color }}>
          <span className="lineup__name">{TEAMS[t].name}</span>
          <span className="lineup__people">
            {teams[t].length === 0 && <span className="muted">{tr("next.nobody")}</span>}
            {teams[t].map((id) => {
              const p = players.find((x) => x.id === id);
              return p ? <Avatar key={id} name={p.name} color={p.color} /> : null;
            })}
          </span>
          <span className="muted lineup__list">{teams[t].map((id) => players.find((x) => x.id === id)?.name).filter(Boolean).join(", ")}</span>
          {i === 0 && <span className="lineup__vs">{tr("common.vs").toUpperCase()}</span>}
        </div>
      ))}
      {first && (
        <p className="lineup__first">
          {tr("next.firstOnMic")} <b style={{ color: first.color }}>{first.name}</b>
        </p>
      )}
    </div>
  );
}
