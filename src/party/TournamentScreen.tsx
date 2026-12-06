import { useEffect, useMemo, useState } from "react";
import { useParty, type PartyPlayer } from "../state/party";
import { useLibraryStore, fmtDuration, songDuration } from "../state/library";
import { useRouter } from "../state/router";
import { partyStartHead } from "../state/flow";
import { Avatar, Button, Modal, cx } from "../ui/components";
import { Cover } from "../ui/Cover";
import { IconBack, IconMic, IconSearch, IconSparkle, IconTrophy } from "../ui/Icons";
import { SongWheel } from "./SongWheel";
import { Badges, useTonight } from "./AchievementsUI";
import { legSingers, matchById, nextMatch, roundKind, seedOf, winsOf, type Match, type Tournament } from "./tournament";
import "./party.css";
import "./fun.css";
import { useT, fmtNumber, type MsgKey } from "../i18n";

type T = ReturnType<typeof useT>;
export const roundLabel = (t: T, tour: Tournament, r: number) => t(`party.tour.round.${roundKind(r, tour.rounds)}` as MsgKey);

/**
 * Tournament on the TV: the animated bracket, the next duel (song pick by wheel or host, who sings
 * when, score to beat), the result of the last duel, and the champion celebration.
 * Shown in place of the Next-up card while a tournament is running.
 */
export function TournamentScreen() {
  const tour = useParty((s) => s.tournament)!;
  const players = useParty((s) => s.players);
  const history = useParty((s) => s.history);
  const replace = useRouter((s) => s.replace);
  const endTournament = useParty((s) => s.endTournament);
  const [confirm, setConfirm] = useState(false);
  const [champOpen, setChampOpen] = useState(!!tour.championId);
  const t = useT();
  const tonight = useTonight();
  const who = (id?: string) => players.find((p) => p.id === id);
  const next = nextMatch(tour);
  const last = tour.lastDecided ? matchById(tour, tour.lastDecided) : undefined;
  // the result banner belongs to the duel that was just sung (not to one settled before a reload)
  const lastFresh = last && history[history.length - 1]?.match === last.id;

  useEffect(() => {
    if (tour.championId) setChampOpen(true);
  }, [tour.championId]);

  const rounds = Array.from({ length: tour.rounds }, (_, r) => tour.matches.filter((m) => m.round === r));
  const champ = who(tour.championId);

  return (
    <div className="screen tourney" data-testid="tournament">
      <div className="screen__head">
        <div className="screen__title">
          <span className="eyebrow eyebrow--gold">{t("party.tour.eyebrow")}</span>
          <h1>{champ ? t("party.tour.crowned") : next ? roundLabel(t, tour, next.round) : t("party.tour.title")}</h1>
        </div>
        <div className="row">
          <Button variant="ghost" onClick={() => setConfirm(true)}>
            {t("party.tour.abandon")}
          </Button>
          <Button variant="ghost" icon={<IconBack />} onClick={() => replace({ name: "party" })}>
            {t("next.lobby")}
          </Button>
        </div>
      </div>

      <div className="tourney__body">
        <div className="bracket" style={{ ["--rounds" as string]: tour.rounds }} role="list" aria-label={t("party.tour.title")}>
          {rounds.map((ms, r) => (
            <div key={r} className="bracket__col" style={{ ["--r" as string]: r }}>
              <div className="bracket__head">{roundLabel(t, tour, r)}</div>
              <div className="bracket__matches">
                {r < tour.rounds - 1
                  ? pairs(ms).map((pr, k) => (
                      <div key={k} className="bracket__pair">
                        {pr.map((m) => (
                          <MatchCard key={m.id} tour={tour} m={m} who={who} next={next?.id === m.id} fresh={lastFresh && last?.id === m.id} />
                        ))}
                      </div>
                    ))
                  : ms.map((m) => (
                      <div key={m.id} className="bracket__pair bracket__pair--final">
                        <MatchCard tour={tour} m={m} who={who} next={next?.id === m.id} fresh={lastFresh && last?.id === m.id} />
                      </div>
                    ))}
              </div>
            </div>
          ))}
          <div className="bracket__col bracket__col--champ" style={{ ["--r" as string]: tour.rounds }}>
            <div className="bracket__head">{t("party.tour.champion")}</div>
            <div className="bracket__matches">
              <div className={cx("bracket__champ", champ && "is-crowned")} style={champ ? { ["--c" as string]: champ.color } : undefined}>
                <IconTrophy size="3.2rem" />
                {champ ? (
                  <>
                    <span className="bracket__champname">{champ.name}</span>
                    <Badges playerId={champ.id} name={champ.name} tonight={tonight} max={4} />
                  </>
                ) : (
                  <span className="muted">{t("party.tour.tbd")}</span>
                )}
              </div>
            </div>
          </div>
        </div>

        <aside className="duel">
          {lastFresh && last && <ResultBanner tour={tour} m={last} who={who} />}
          {next ? (
            <NextDuel tour={tour} m={next} who={who} />
          ) : champ ? (
            <div className="duel__card duel__card--champ" style={{ ["--c" as string]: champ.color }}>
              <span className="eyebrow eyebrow--gold">{t("party.tour.crowned")}</span>
              <span className="duel__champ">{champ.name}</span>
              <span className="muted">{t("party.tour.duelsWon", { count: winsOf(tour, champ.id) })}</span>
              <EndNight />
            </div>
          ) : null}
        </aside>
      </div>

      {champ && champOpen && <Champion tour={tour} champ={champ} onClose={() => setChampOpen(false)} />}

      <Modal open={confirm} onClose={() => setConfirm(false)} title={t("party.tour.abandonTitle")}>
        <p className="muted">{t("party.tour.abandonBody")}</p>
        <div className="row" style={{ marginTop: "1.4rem" }}>
          <Button
            variant="danger"
            onClick={() => {
              endTournament();
              setConfirm(false);
              replace({ name: "party" });
            }}
          >
            {t("party.tour.abandon")}
          </Button>
          <Button variant="ghost" autoFocusNav onClick={() => setConfirm(false)}>
            {t("party.tour.keep")}
          </Button>
        </div>
      </Modal>
    </div>
  );
}

function pairs<X>(a: X[]): X[][] {
  const out: X[][] = [];
  for (let i = 0; i < a.length; i += 2) out.push(a.slice(i, i + 2));
  return out;
}

type Who = (id?: string) => PartyPlayer | undefined;

function MatchCard({ tour, m, who, next, fresh }: { tour: Tournament; m: Match; who: Who; next: boolean; fresh?: boolean }) {
  const t = useT();
  const bye = m.decidedBy === "bye";
  return (
    <div className={cx("bm", next && "is-next", m.winner && "is-done", fresh && "is-fresh")} style={{ ["--s" as string]: m.slot }} role="listitem" data-match={m.id}>
      {(["a", "b"] as const).map((side) => {
        const id = m[side];
        const p = who(id);
        const leg = id ? m.legs[id] : undefined;
        const won = !!id && m.winner === id;
        const out = !!m.winner && !!id && !won;
        return (
          <div key={side} className={cx("bm__p", won && "is-win", out && "is-out", !p && "is-empty")} style={p ? { ["--c" as string]: p.color } : undefined}>
            {p ? (
              <>
                <Avatar name={p.name} color={p.color} size="sm" />
                <span className="bm__name">{p.name}</span>
                <span className="bm__seed" title={t("party.tour.seed", { n: seedOf(tour, p.id) })}>
                  {seedOf(tour, p.id)}
                </span>
                <span className="bm__pts">{leg ? fmtNumber(leg.total) : ""}</span>
              </>
            ) : (
              <span className="bm__name muted">{bye ? t("party.tour.bye") : t("party.tour.tbd")}</span>
            )}
          </div>
        );
      })}
    </div>
  );
}

function ResultBanner({ tour, m, who }: { tour: Tournament; m: Match; who: Who }) {
  const t = useT();
  const w = who(m.winner);
  const l = who(m.winner === m.a ? m.b : m.a);
  if (!w || !l) return null;
  const sw = m.legs[w.id]?.total ?? 0;
  const sl = m.legs[l.id]?.total ?? 0;
  return (
    <div className="duel__result" role="status" style={{ ["--c" as string]: w.color }} data-testid="duel-result">
      <span className="duel__resultkicker">{roundLabel(t, tour, m.round)}</span>
      <span className="duel__resultname">{t("party.tour.wins", { name: w.name })}</span>
      <span className="muted">
        {m.decidedBy === "line" ? t("party.tour.byLine") : m.decidedBy === "seed" ? t("party.tour.bySeed") : t("party.tour.byScore", { a: fmtNumber(sw), b: fmtNumber(sl) })}
      </span>
    </div>
  );
}

function NextDuel({ tour, m, who }: { tour: Tournament; m: Match; who: Who }) {
  const t = useT();
  const songs = useLibraryStore((s) => s.songs);
  const setMatchSong = useParty((s) => s.setMatchSong);
  const queueMatch = useParty((s) => s.queueMatch);
  const [wheel, setWheel] = useState(false);
  const [host, setHost] = useState(false);
  const a = who(m.a)!;
  const b = who(m.b)!;
  const entry = m.songId ? songs.find((e) => e.id === m.songId) : undefined;
  const up = legSingers(tour, m);
  const sungFirst = [m.a, m.b].find((id) => id && m.legs[id]);
  const first = who(up[0]);
  const other = up[0] === a.id ? b : a;
  const sing = () => {
    if (queueMatch()) partyStartHead();
  };
  const pickWheel = tour.pick === "wheel";
  return (
    <div className="duel__card" data-testid="next-duel">
      <span className="eyebrow eyebrow--gold">
        {t("party.tour.nextMatch")} · {roundLabel(t, tour, m.round)}
      </span>
      <div className="duel__vs">
        {[a, b].map((p, i) => (
          <div key={p.id} className={cx("duel__who", up.includes(p.id) && "is-up")} style={{ ["--c" as string]: p.color }}>
            <Avatar name={p.name} color={p.color} size="lg" />
            <span className="duel__name">{p.name}</span>
            <span className="muted">{m.legs[p.id] ? fmtNumber(m.legs[p.id].total) : t("party.tour.seed", { n: seedOf(tour, p.id) })}</span>
            {i === 0 && <span className="duel__vsmark">{t("common.vs").toUpperCase()}</span>}
          </div>
        ))}
      </div>
      <p className="duel__how">
        {tour.mics === 2
          ? t("party.tour.together")
          : sungFirst && first
            ? `${t("party.tour.turn", { name: first.name })} · ${t("party.tour.toBeat", { score: fmtNumber(m.legs[sungFirst].total) })}`
            : first
              ? t("party.tour.singsFirst", { name: first.name, other: other.name })
              : ""}
      </p>
      {entry ? (
        <div className="duel__song">
          <span className="duel__art">
            <Cover entry={entry} />
          </span>
          <span className="duel__songinfo">
            <span className="duel__title">{entry.song.header.title}</span>
            <span className="muted">
              {entry.song.header.artist} · {fmtDuration(songDuration(entry))}
            </span>
          </span>
          {!sungFirst && (
            <Button size="sm" variant="ghost" onClick={() => (pickWheel ? setWheel(true) : setHost(true))}>
              {t("party.tour.change")}
            </Button>
          )}
        </div>
      ) : (
        <div className="duel__pick">
          <span className="muted">{t("party.tour.pickSong")}</span>
          <div className="row">
            <Button variant={pickWheel ? "gold" : "secondary"} size="lg" icon={<IconSparkle />} onClick={() => setWheel(true)} autoFocusNav={pickWheel}>
              {t("party.tour.spin")}
            </Button>
            <Button variant={pickWheel ? "secondary" : "gold"} size="lg" icon={<IconSearch />} onClick={() => setHost(true)} autoFocusNav={!pickWheel}>
              {t("party.tour.hostPick")}
            </Button>
          </div>
        </div>
      )}
      <Button variant="primary" size="xl" icon={<IconMic />} disabled={!entry} onClick={sing} autoFocusNav={!!entry}>
        {t("party.tour.sing")}
      </Button>
      <SongWheel open={wheel} onClose={() => setWheel(false)} onPicked={() => undefined} onPick={(id) => setMatchSong(m.id, id)} />
      <HostPicker open={host} onClose={() => setHost(false)} onPick={(id) => setMatchSong(m.id, id)} />
    </div>
  );
}

function HostPicker({ open, onClose, onPick }: { open: boolean; onClose: () => void; onPick: (songId: string) => void }) {
  const songs = useLibraryStore((s) => s.songs);
  const t = useT();
  const [q, setQ] = useState("");
  const shown = useMemo(() => {
    const n = q.trim().toLocaleLowerCase();
    return songs
      .filter((e) => e.status !== "importing" && e.status !== "failed")
      .filter((e) => !n || `${e.song.header.title} ${e.song.header.artist}`.toLocaleLowerCase().includes(n))
      .sort((a, b) => a.song.header.title.localeCompare(b.song.header.title));
  }, [songs, q]);
  return (
    <Modal open={open} onClose={onClose} title={t("party.tour.pickSong")} wide>
      <div className="picker">
        <div className="search">
          <IconSearch className="search__icon" />
          <input className="k-input search__input" type="search" placeholder={t("lobby.search")} aria-label={t("lib.searchAria")} value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
        <div className="picker__grid">
          {shown.map((e, i) => (
            <button
              key={e.id}
              type="button"
              className="picker__item"
              data-autofocus={i === 0 ? "" : undefined}
              onClick={() => {
                onPick(e.id);
                onClose();
              }}
            >
              <span className="picker__art">
                <Cover entry={e} />
              </span>
              <span className="picker__info">
                <span className="picker__title">{e.song.header.title}</span>
                <span className="muted">
                  {e.song.header.artist} · {fmtDuration(songDuration(e))}
                </span>
              </span>
            </button>
          ))}
        </div>
      </div>
    </Modal>
  );
}

/** "End the night": opens the awards show on the leaderboard. */
export function EndNight({ size = "lg", autoFocus }: { size?: "lg" | "xl"; autoFocus?: boolean }) {
  const t = useT();
  const replace = useRouter((s) => s.replace);
  const open = useParty((s) => s.setAwardsOpen);
  return (
    <Button
      variant="gold"
      size={size}
      icon={<IconTrophy />}
      autoFocusNav={autoFocus}
      onClick={() => {
        open(true);
        replace({ name: "leaderboard", final: true });
      }}
    >
      {t("party.endNight")}
    </Button>
  );
}

function Champion({ tour, champ, onClose }: { tour: Tournament; champ: PartyPlayer; onClose: () => void }) {
  const t = useT();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" || e.key === "Backspace") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);
  return (
    <div className="champ" role="dialog" aria-modal="true" aria-label={t("party.tour.crowned")} style={{ ["--c" as string]: champ.color }} data-nav-scope="" data-testid="champion">
      <div className="champ__rays" aria-hidden="true" />
      <div className="champ__confetti" aria-hidden="true">
        {Array.from({ length: 44 }, (_, i) => (
          <i key={i} style={{ ["--i" as string]: i, ["--x" as string]: `${(i * 37) % 100}%`, ["--cc" as string]: ["#FF3D8B", "#3DE0FF", "#FFC53D", "#7CF0A9", champ.color][i % 5] }} />
        ))}
      </div>
      <div className="champ__card">
        <div className="champ__trophy">
          <IconTrophy size="100%" />
        </div>
        <span className="champ__kicker">{t("party.tour.crowned")}</span>
        <span className="champ__name">{champ.name}</span>
        <span className="champ__meta">{t("party.tour.duelsWon", { count: winsOf(tour, champ.id) })}</span>
        <div className="row champ__actions">
          <EndNight size="xl" autoFocus />
          <Button size="lg" variant="ghost" onClick={onClose}>
            {t("party.tour.title")}
          </Button>
        </div>
      </div>
    </div>
  );
}
