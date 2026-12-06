import { useMemo, useState } from "react";
import { useParty, leaderboard, PLAYER_COLORS, type PartyPlayer, type QueueItem, type SingMode } from "../state/party";
import { useLibraryStore, isDuet, fmtDuration, songDuration } from "../state/library";
import { useSettings } from "../state/settings";
import { useRouter } from "../state/router";
import { toast } from "../state/toasts";
import { Avatar, Badge, Button, Card, Field, Modal, Select, Tabs, cx } from "../ui/components";
import { Cover } from "../ui/Cover";
import { StatusBadge } from "../ui/SongCard";
import { IconDown, IconEdit, IconMic, IconPlus, IconTrash, IconTrophy, IconUp, IconUsers, IconQueue, IconSearch, IconPlay, IconSwords, IconDuet } from "../ui/Icons";
import { useMics, micOptions, DIFFICULTY_OPTIONS, CHANNEL_OPTIONS } from "../ui/hooks";
import { ModePicker } from "./ModePicker";
import { GuestPanel, PendingRequests } from "../ui/guests";
import { SongWheel } from "./SongWheel";
import { TEAMS, TEAM_IDS, modeInfo, raceName, splitTeams, teamTotals, type TeamId } from "./logic";
import { TOURNEY_MAX, TOURNEY_MIN } from "./tournament";
import { Badges, useTonight } from "./AchievementsUI";
import "./party.css";
import "./modes.css";
import { useT, fmtNumber, fmtList, type MsgKey } from "../i18n";

const MODE_LABEL: Record<SingMode, MsgKey> = { solo: "sing.solo", duel: "sheet.modeDuel", duet: "common.duet" };

export function PartyLobby() {
  const { players, queue, history, addPlayer, newNight, mode, opts, tournament, startTournament } = useParty();
  const tonight = useTonight();
  const t = useT();
  const [wheel, setWheel] = useState(false);
  const teamMode = mode === "passmic" || (mode === "race" && opts.raceTeams);
  const teamNight = useMemo(() => teamTotals(history), [history]);
  const settings = useSettings();
  const go = useRouter((s) => s.go);
  const [editPlayer, setEditPlayer] = useState<string | null>(null);
  const [editItem, setEditItem] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const board = useMemo(() => leaderboard(history), [history]);

  const tourOk = !!tournament || (players.length >= TOURNEY_MIN && players.length <= TOURNEY_MAX);
  const canStart = mode === "tournament" ? tourOk : players.length > 0 && (queue.length > 0 || mode === "wheel");
  const modeName = mode === "race" ? raceName(opts.target) : modeInfo(mode).name;
  const start = () => {
    if (mode === "tournament") {
      if (tournament || startTournament()) go({ name: "nextUp" });
      return;
    }
    if (queue.length) go({ name: "nextUp" });
    else setWheel(true);
  };

  return (
    <div className="screen party">
      <div className="screen__head">
        <div className="screen__title">
          <span className="eyebrow eyebrow--gold">{t("lobby.eyebrow", { mode: modeName })}</span>
          <h1>{t("lobby.title")}</h1>
          <p className="lede">
            {history.length > 0
              ? t("lobby.sungSoFar", { count: history.length })
              : t("lobby.lede")}
          </p>
        </div>
        <div className="row">
          {history.length > 0 && (
            <Button variant="ghost" icon={<IconTrophy />} onClick={() => go({ name: "leaderboard" })}>
              {t("lobby.leaderboard")}
            </Button>
          )}
          <Button variant="ghost" onClick={() => setConfirmReset(true)}>
            {t("lobby.newNight")}
          </Button>
          <Button variant="primary" size="xl" icon={<IconPlay />} disabled={!canStart} onClick={start} autoFocusNav={canStart}>
            {mode === "tournament" ? (tournament ? t("party.tour.title") : t("party.tour.start")) : t("lobby.start")}
          </Button>
        </div>
      </div>

      <ModePicker onSpin={() => (players.length ? setWheel(true) : toast(t("lobby.addSingerFirst"), "warn"))} />

      <GuestPanel />

      <div className="party__cols">
        {/* Singers */}
        <Card className="party__panel">
          <div className="party__panelhead">
            <h2 className="section-title">
              <IconUsers /> {t("sheet.singers")}
            </h2>
            <span className="muted">{players.length}</span>
          </div>
          <div className="party__list">
            {teamMode && <TeamLists onEdit={setEditPlayer} />}
            {!teamMode && players.map((p) => (
              <button
                key={p.id}
                type="button"
                className="singer"
                style={{ ["--c" as string]: p.color }}
                onClick={() => setEditPlayer(p.id)}
                aria-label={t("lobby.singerAria", { name: p.name, difficulty: t(DIFF_KEY[p.difficulty]) })}
              >
                <Avatar name={p.name} color={p.color} />
                <span className="singer__main">
                  <span className="singer__name">{p.name}</span>
                  <span className="singer__sub">
                    {t(DIFF_KEY[p.difficulty])} · {p.channel === 1 ? t("lobby.rightChannel") : t("mic.chLeft")}
                  </span>
                  <Badges playerId={p.id} name={p.name} tonight={tonight} max={5} />
                </span>
                <IconEdit className="singer__edit" />
              </button>
            ))}
            <button
              type="button"
              className="party__add"
              autoFocus={false}
              data-autofocus={!canStart && players.length === 0 ? "" : undefined}
              onClick={() => {
                const p = addPlayer({
                  name: players.length === 0 ? settings.playerName : undefined,
                  difficulty: settings.defaultDifficulty,
                  micDeviceId: settings.micDeviceId,
                  channel: settings.micChannel,
                });
                setEditPlayer(p.id);
              }}
            >
              <IconPlus /> {t("lobby.addSinger")}
            </button>
          </div>
        </Card>

        {/* Queue */}
        <Card className="party__panel party__panel--queue">
          <div className="party__panelhead">
            <h2 className="section-title">
              <IconQueue /> {t("lobby.queue")}
            </h2>
            <span className="muted">{queue.length}</span>
          </div>
          <div className="party__list">
            <PendingRequests />
            {queue.length === 0 && (
              <p className="muted party__hint">
                {mode === "wheel" ? t("lobby.wheelNoQueue") : t("lobby.noSongs")}
              </p>
            )}
            {queue.map((q, i) => (
              <QueueRow key={q.id} item={q} index={i} last={i === queue.length - 1} players={players} onEdit={() => setEditItem(q.id)} teams={teamMode} />
            ))}
            <button
              type="button"
              className="party__add"
              data-autofocus={!canStart && players.length > 0 ? "" : undefined}
              onClick={() => (players.length ? setPicking(true) : toast(t("lobby.addSingerFirst"), "warn"))}
            >
              <IconPlus /> {t("nav.import")}
            </button>
          </div>
        </Card>

        {/* Night board */}
        <Card className="party__panel party__panel--board">
          <div className="party__panelhead">
            <h2 className="section-title">
              <IconTrophy /> {t("lobby.nightBoard")}
            </h2>
          </div>
          {teamNight.rounds > 0 && (
            <div className="teamtally" aria-label={t("lobby.teamTotals")}>
              {TEAM_IDS.map((id) => (
                <div key={id} className="teamtally__team" style={{ ["--tc" as string]: TEAMS[id].color }}>
                  <span className="teamtally__name">{TEAMS[id].name}</span>
                  <span className="teamtally__pts">{fmtNumber(teamNight.total[id])}</span>
                  <span className="muted">
                    {t("lobby.rounds", { count: teamNight.wins[id] })}
                  </span>
                </div>
              ))}
            </div>
          )}
          {board.length === 0 ? (
            <div className="party__boardempty">
              <div className="party__trophy">
                <IconTrophy size="3.4rem" />
              </div>
              <p className="muted">{t("lobby.boardEmpty")}</p>
            </div>
          ) : (
            <ol className="miniboard">
              {board.slice(0, 5).map((r, i) => (
                <li key={r.playerId} className={cx("miniboard__row", i === 0 && "is-mvp")} style={{ ["--c" as string]: r.color }}>
                  <span className="miniboard__rank">{i + 1}</span>
                  <Avatar name={r.name} color={r.color} size="sm" />
                  <span className="miniboard__name">{r.name}</span>
                  <Badges playerId={r.playerId} name={r.name} tonight={tonight} max={3} />
                  <span className="miniboard__pts">{fmtNumber(r.total)}</span>
                </li>
              ))}
            </ol>
          )}
          {board.length > 0 && (
            <Button variant="ghost" size="sm" onClick={() => go({ name: "leaderboard" })}>
              {t("lobby.fullBoard")}
            </Button>
          )}
        </Card>
      </div>

      <PlayerEditor id={editPlayer} onClose={() => setEditPlayer(null)} />
      <QueueItemEditor id={editItem} onClose={() => setEditItem(null)} />
      <SongPicker open={picking} onClose={() => setPicking(false)} />
      <SongWheel open={wheel} onClose={() => setWheel(false)} onPicked={() => go({ name: "nextUp" })} />
      <Modal open={confirmReset} onClose={() => setConfirmReset(false)} title={t("lobby.resetTitle")}>
        <p className="muted">{t("lobby.resetBody")}</p>
        <div className="row" style={{ marginTop: "1.4rem" }}>
          <Button
            variant="danger"
            onClick={() => {
              newNight();
              setConfirmReset(false);
              toast(t("lobby.resetToast"), "ok");
            }}
          >
            {t("lobby.resetConfirm")}
          </Button>
          <Button variant="ghost" autoFocusNav onClick={() => setConfirmReset(false)}>
            {t("lobby.keepGoing")}
          </Button>
        </div>
      </Modal>
    </div>
  );
}

const DIFF_KEY: Record<string, MsgKey> = { easy: "diff.easy", normal: "diff.normal", hard: "diff.hard" };

function TeamLists({ onEdit }: { onEdit: (id: string) => void }) {
  const players = useParty((s) => s.players);
  const teamOf = useParty((s) => s.teamOf);
  const setTeam = useParty((s) => s.setTeam);
  const tr = useT();
  const lineup = splitTeams(
    players.map((p) => p.id),
    teamOf,
  );
  return (
    <div className="teamlists">
      {TEAM_IDS.map((t) => {
        const other: TeamId = t === "A" ? "B" : "A";
        return (
          <div key={t} className="teamlist" style={{ ["--tc" as string]: TEAMS[t].color }} aria-label={TEAMS[t].name} role="group">
            <div className="teamlist__head">
              <span className="teamlist__dot" />
              {TEAMS[t].name}
              <span className="muted">{lineup[t].length}</span>
            </div>
            {lineup[t].length === 0 && <p className="muted teamlist__empty">{tr("lobby.nobodyYet")}</p>}
            {lineup[t].map((id) => {
              const p = players.find((x) => x.id === id)!;
              return (
                <div key={id} className="teamlist__row">
                  <button type="button" className="singer" style={{ ["--c" as string]: p.color }} onClick={() => onEdit(p.id)} aria-label={tr("lobby.singerAria", { name: p.name, difficulty: tr(DIFF_KEY[p.difficulty]) })}>
                    <Avatar name={p.name} color={p.color} />
                    <span className="singer__main">
                      <span className="singer__name">{p.name}</span>
                      <span className="singer__sub">{tr(DIFF_KEY[p.difficulty])}</span>
                    </span>
                  </button>
                  <Button size="sm" variant="ghost" aria-label={tr("lobby.moveTo", { name: p.name, team: TEAMS[other].name })} onClick={() => setTeam(id, other)}>
                    {t === "A" ? "→" : "←"}
                  </Button>
                </div>
              );
            })}
          </div>
        );
      })}
    </div>
  );
}

function QueueRow({ item, index, last, players, onEdit, teams }: { item: QueueItem; index: number; last: boolean; players: PartyPlayer[]; onEdit: () => void; teams?: boolean }) {
  const entry = useLibraryStore((s) => s.songs.find((x) => x.id === item.songId));
  const { move, dequeue } = useParty();
  const t = useT();
  const singers = item.playerIds.map((id) => players.find((p) => p.id === id)).filter(Boolean) as PartyPlayer[];
  if (!entry) return null;
  return (
    <div className={cx("qrow", index === 0 && "is-next")}>
      <button type="button" className="qrow__main" onClick={onEdit} aria-label={t("lobby.queueAria", { title: entry.song.header.title, singers: fmtList(singers.map((s) => s.name)) })}>
        <span className="qrow__art">
          <Cover entry={entry} />
        </span>
        <span className="qrow__info">
          <span className="qrow__title">{entry.song.header.title}</span>
          <span className="qrow__singers">
            {teams && <span className="muted">{t("lobby.teamsTurns")}</span>}
            {!teams && singers.length === 0 && <span className="warn-text">{t("lobby.pickSingers")}</span>}
            {!teams && singers.map((s, i) => (
              <span key={s.id} className="qrow__singer" style={{ color: s.color }}>
                {i > 0 && <span className="muted">{item.mode === "duel" ? ` ${t("common.vs")} ` : " & "}</span>}
                {s.name}
              </span>
            ))}
            {!teams && <span className="muted"> · {t(MODE_LABEL[item.mode])}</span>}
            {item.requestedBy && <span className="qrow__req"> · {t("lobby.requestedBy", { name: item.requestedBy })}</span>}
          </span>
        </span>
        {index === 0 && <span className="qrow__next">{t("lobby.next")}</span>}
        {entry.status === "needs-review" && index !== 0 && <Badge tone="amber">{t("lobby.review")}</Badge>}
      </button>
      <div className="qrow__tools">
        <Button size="sm" variant="ghost" aria-label={t("lobby.moveUp")} icon={<IconUp />} disabled={index === 0} onClick={() => move(item.id, -1)} />
        <Button size="sm" variant="ghost" aria-label={t("lobby.moveDown")} icon={<IconDown />} disabled={last} onClick={() => move(item.id, 1)} />
        <Button size="sm" variant="ghost" aria-label={t("lobby.removeFromQueue")} icon={<IconTrash />} onClick={() => dequeue(item.id)} />
      </div>
    </div>
  );
}

function PlayerEditor({ id, onClose }: { id: string | null; onClose: () => void }) {
  const player = useParty((s) => s.players.find((p) => p.id === id));
  const { updatePlayer, removePlayer } = useParty();
  const { mics } = useMics();
  const t = useT();
  return (
    <Modal open={!!player} onClose={onClose} title={player ? t("lobby.singerTitle", { name: player.name || "..." }) : ""}>
      {player && (
        <div className="editor-form">
          <Field label={t("lobby.name")} value={player.name} maxLength={20} onChange={(e) => updatePlayer(player.id, { name: e.target.value })} data-autofocus="" />
          <div className="k-field">
            <span className="k-field__label">{t("lobby.color")}</span>
            <div className="swatches" role="radiogroup" aria-label={t("lobby.color")}>
              {PLAYER_COLORS.map((c) => (
                <button
                  key={c}
                  type="button"
                  role="radio"
                  aria-checked={player.color === c}
                  aria-label={c}
                  className={cx("swatch", player.color === c && "is-active")}
                  style={{ ["--c" as string]: c }}
                  onClick={() => updatePlayer(player.id, { color: c })}
                />
              ))}
            </div>
          </div>
          <div className="k-field">
            <span className="k-field__label">{t("lobby.difficulty")}</span>
            <Tabs label={t("lobby.difficulty")} value={player.difficulty} onChange={(v) => updatePlayer(player.id, { difficulty: v })} options={DIFFICULTY_OPTIONS} color={player.color} />
          </div>
          <Select
            label={t("mic.microphone")}
            value={player.micDeviceId ?? "default"}
            options={micOptions(mics)}
            onChange={(v) => updatePlayer(player.id, { micDeviceId: v === "default" ? undefined : v })}
          />
          <div className="k-field">
            <span className="k-field__label">{t("lobby.micChannel")}</span>
            <Tabs label={t("lobby.micChannel")} value={String(player.channel)} onChange={(v) => updatePlayer(player.id, { channel: Number(v) })} options={CHANNEL_OPTIONS} size="sm" color={player.color} />
          </div>
          <div className="row" style={{ marginTop: "0.6rem" }}>
            <Button variant="primary" onClick={onClose}>
              {t("common.done")}
            </Button>
            <div className="grow" />
            <Button
              variant="danger"
              icon={<IconTrash />}
              onClick={() => {
                removePlayer(player.id);
                onClose();
              }}
            >
              {t("lobby.removeSinger")}
            </Button>
          </div>
        </div>
      )}
    </Modal>
  );
}

function QueueItemEditor({ id, onClose }: { id: string | null; onClose: () => void }) {
  const item = useParty((s) => s.queue.find((q) => q.id === id));
  const players = useParty((s) => s.players);
  const updateItem = useParty((s) => s.updateItem);
  const t = useT();
  const entry = useLibraryStore((s) => (item ? s.songs.find((x) => x.id === item.songId) : undefined));
  if (!item || !entry) return <Modal open={false} onClose={onClose}>{null}</Modal>;
  const slots = item.mode === "solo" ? 1 : 2;
  const setSlot = (slot: number, pid: string) => {
    const ids = item.playerIds.slice(0, slots);
    while (ids.length < slots) ids.push("");
    const other = ids.indexOf(pid);
    if (other >= 0 && other !== slot) ids[other] = ids[slot];
    ids[slot] = pid;
    updateItem(item.id, { playerIds: ids.filter(Boolean) });
  };
  return (
    <Modal open onClose={onClose} title={entry.song.header.title}>
      <div className="editor-form">
        <Tabs
          label={t("sheet.mode")}
          value={item.mode}
          onChange={(m) => updateItem(item.id, { mode: m })}
          options={[
            { value: "solo", label: t("sing.solo"), icon: <IconMic /> },
            { value: "duel", label: t("sheet.modeDuel"), icon: <IconSwords /> },
            { value: "duet", label: t("common.duet"), icon: <IconDuet />, disabled: !isDuet(entry) },
          ]}
        />
        {Array.from({ length: slots }, (_, slot) => (
          <div className="k-field" key={slot}>
            <span className="k-field__label">{slots === 1 ? t("wiz.sumSinger") : item.mode === "duet" ? t("lobby.part", { n: slot + 1, name: entry.song.tracks[slot]?.name ?? "P" + (slot + 1) }) : t("player.default", { n: slot + 1 })}</span>
            <div className="row">
              {players.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  className={cx("pick-chip", item.playerIds[slot] === p.id && "is-active")}
                  style={{ ["--c" as string]: p.color }}
                  aria-pressed={item.playerIds[slot] === p.id}
                  onClick={() => setSlot(slot, p.id)}
                >
                  <Avatar name={p.name} color={p.color} size="sm" />
                  {p.name}
                </button>
              ))}
            </div>
          </div>
        ))}
        <div className="row">
          <Button variant="primary" onClick={onClose}>
            {t("common.done")}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

function SongPicker({ open, onClose }: { open: boolean; onClose: () => void }) {
  const songs = useLibraryStore((s) => s.songs);
  const enqueue = useParty((s) => s.enqueue);
  const [q, setQ] = useState("");
  const t = useT();
  const [mode, setMode] = useState<SingMode>("solo");
  const shown = useMemo(() => {
    const n = q.trim().toLocaleLowerCase();
    return songs
      .filter((e) => e.status !== "importing" && e.status !== "failed")
      .filter((e) => !n || `${e.song.header.title} ${e.song.header.artist}`.toLocaleLowerCase().includes(n))
      .sort((a, b) => a.song.header.title.localeCompare(b.song.header.title));
  }, [songs, q]);
  return (
    <Modal open={open} onClose={onClose} title={t("lobby.pickerTitle")} wide>
      <div className="picker">
        <div className="row">
          <div className="search grow">
            <IconSearch className="search__icon" />
            <input className="k-input search__input" type="search" placeholder={t("lobby.search")} aria-label={t("lib.searchAria")} value={q} onChange={(e) => setQ(e.target.value)} />
          </div>
          <Tabs
            label={t("lobby.pickerMode")}
            value={mode}
            onChange={setMode}
            size="sm"
            options={[
              { value: "solo", label: t("sing.solo") },
              { value: "duel", label: t("sheet.modeDuel") },
              { value: "duet", label: t("common.duet") },
            ]}
          />
        </div>
        <div className="picker__grid">
          {shown.map((e, i) => (
            <button
              key={e.id}
              type="button"
              className="picker__item"
              data-autofocus={i === 0 ? "" : undefined}
              onClick={() => {
                const m = mode === "duet" && !isDuet(e) ? "duel" : mode;
                enqueue(e.id, m);
                toast(t("lobby.queuedToast", { title: e.song.header.title }), "ok", 1800);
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
                <span className="row">
                  <StatusBadge entry={e} />
                  {isDuet(e) && <Badge tone="p2">{t("common.duet")}</Badge>}
                </span>
              </span>
              <IconPlus className="picker__plus" />
            </button>
          ))}
        </div>
        <div className="row">
          <span className="muted grow">{t("lobby.pickerHint")}</span>
          <Button variant="primary" onClick={onClose}>
            {t("common.done")}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
