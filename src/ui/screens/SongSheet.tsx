import { useEffect, useState } from "react";
import type { SongEntry } from "../../chart/types";
import type { Difficulty } from "../../score/types";
import { Modal, Button, Tabs, Badge, Select, Avatar } from "../components";
import { Cover } from "../Cover";
import { StatusBadge } from "../SongCard";
import { IconDuet, IconEdit, IconMic, IconQueue, IconSwords, IconPlay, IconPause, IconWave, IconTrophy, IconSparkle } from "../Icons";
import { useSettings } from "../../state/settings";
import { useParty, type SingMode, PLAYER_COLORS } from "../../state/party";
import { fmtDuration, isDuet, useSongDuration } from "../../state/library";
import { useScores, useSongScores, sortedSingers, nameKey } from "../../state/scores";
import { HighScoreTable, fmtScore } from "../Scores";
import { startQuickSing, openEditor } from "../../state/flow";
import { useRouter } from "../../state/router";
import { toast } from "../../state/toasts";
import { useMics, micOptions, DIFFICULTY_OPTIONS, CHANNEL_OPTIONS } from "../hooks";
import { schedulePreview, stopPreview, usePreview } from "../preview";
import { EditorScreen, SingScreen, type PlayerSetup } from "../deps";
import { useT, isDefaultPlayerName } from "../../i18n";
import { useIsFavourite, useLibraryPrefs } from "../../state/libraryPrefs";
import { PlaylistPicker } from "./library/PlaylistDialogs";
import { IconHeart, IconPlaylist } from "./library/icons";

interface Draft {
  name: string;
  difficulty: Difficulty;
  micDeviceId: string;
  channel: number;
}

/** Song detail + quick player setup. Enter on "Sing" starts right away. */
export function SongSheet({ entry, onClose }: { entry: SongEntry | null; onClose: () => void }) {
  return (
    <Modal open={!!entry} onClose={onClose} side labelledBy="song-sheet-title">
      {entry && <SheetBody entry={entry} onClose={onClose} />}
    </Modal>
  );
}

function SheetBody({ entry, onClose }: { entry: SongEntry; onClose: () => void }) {
  // the sheet leads to the stage or the editor: have their chunks ready before the button is pressed
  useEffect(() => {
    void SingScreen.preload().catch(() => undefined);
    void EditorScreen.preload().catch(() => undefined);
  }, []);
  const settings = useSettings();
  const t = useT();
  const partyPlayers = useParty((s) => s.players);
  const enqueue = useParty((s) => s.enqueue);
  const { mics } = useMics();
  const duet = isDuet(entry);
  const [mode, setMode] = useState<SingMode>("solo");
  const previewing = usePreview((s) => s.id === entry.id);
  const [drafts, setDrafts] = useState<Draft[]>(() => [
    {
      name: settings.playerName && !isDefaultPlayerName(settings.playerName) ? settings.playerName : t("player.default", { n: 1 }),
      difficulty: settings.defaultDifficulty,
      micDeviceId: settings.micDeviceId ?? "default",
      channel: settings.micChannel,
    },
    {
      name: partyPlayers[1]?.name ?? t("player.default", { n: 2 }),
      difficulty: settings.defaultDifficulty,
      micDeviceId: settings.micDeviceId ?? "default",
      channel: settings.micChannel === 0 ? 1 : 0,
    },
  ]);
  useEffect(() => () => stopPreview(), []);
  const dur = useSongDuration(entry);
  const top = useSongScores(entry.id);
  const singerMap = useScores((s) => s.singers);
  const fav = useIsFavourite(entry.id);
  const [picker, setPicker] = useState(false);
  const inLists = useLibraryPrefs((s) => s.playlists.filter((p) => p.songIds.includes(entry.id)).length);

  const count = mode === "solo" ? 1 : 2;
  const h = entry.song.header;
  const update = (i: number, patch: Partial<Draft>) => setDrafts((d) => d.map((x, j) => (j === i ? { ...x, ...patch } : x)));

  const remember = () => {
    // remember singer 1 for next time
    if (drafts[0].name.trim()) settings.set("playerName", drafts[0].name.trim());
    if (drafts[0].micDeviceId !== (settings.micDeviceId ?? "default"))
      settings.set("micDeviceId", drafts[0].micDeviceId === "default" ? undefined : drafts[0].micDeviceId);
    if (drafts[0].channel !== settings.micChannel) settings.set("micChannel", drafts[0].channel);
  };
  const setupFor = (d: Draft, i: number, trackIndex: number): PlayerSetup => ({
    name: d.name.trim() || t("player.default", { n: i + 1 }),
    color: PLAYER_COLORS[i],
    difficulty: d.difficulty,
    micDeviceId: d.micDeviceId === "default" ? undefined : d.micDeviceId,
    channel: d.channel,
    trackIndex,
  });

  const sing = () => {
    const players: PlayerSetup[] = drafts.slice(0, count).map((d, i) => setupFor(d, i, mode === "duet" ? i : 0));
    remember();
    onClose();
    startQuickSing(entry, players);
  };

  /** practice: one singer, guide vocal on, loop/slow-down; the score is shown but never saved */
  const practice = () => {
    remember();
    onClose();
    startQuickSing(entry, [setupFor(drafts[0], 0, 0)], { practice: true });
  };

  // quick picks: party singers first, then everyone who sang before (most recent first)
  const picks = (() => {
    const seen = new Set<string>();
    const out: { key: string; name: string; color: string; songs?: number; best?: string; party?: (typeof partyPlayers)[number] }[] = [];
    partyPlayers.forEach((p) => {
      seen.add(nameKey(p.name));
      const st = singerMap[nameKey(p.name)];
      out.push({ key: "p" + p.id, name: p.name, color: p.color, songs: st?.songs, best: st?.best[0]?.title, party: p });
    });
    sortedSingers(singerMap).forEach((sg, i) => {
      if (seen.has(nameKey(sg.name))) return;
      seen.add(nameKey(sg.name));
      out.push({ key: "s" + nameKey(sg.name), name: sg.name, color: PLAYER_COLORS[(partyPlayers.length + i) % PLAYER_COLORS.length], songs: sg.songs, best: sg.best[0]?.title });
    });
    return out.slice(0, 10);
  })();
  const pick = (pk: (typeof picks)[number]) => {
    const active = drafts.slice(0, count);
    if (active.some((d) => d.name === pk.name)) return;
    // solo: replace singer 1; duel/duet: fill a placeholder "Singer N" slot first, else singer 2
    const placeholder = active.findIndex((d) => isDefaultPlayerName(d.name.trim()));
    const slot = count === 1 ? 0 : placeholder >= 0 ? placeholder : 1;
    const p = pk.party;
    update(slot, p ? { name: p.name, difficulty: p.difficulty, micDeviceId: p.micDeviceId ?? "default", channel: p.channel } : { name: pk.name });
  };

  const modes = [
    { value: "solo" as const, label: t("sheet.modeSolo"), icon: <IconMic /> },
    { value: "duel" as const, label: t("sheet.modeDuel"), icon: <IconSwords /> },
    ...(duet ? [{ value: "duet" as const, label: t("common.duet"), icon: <IconDuet /> }] : []),
  ];

  return (
    <div className="sheet">
      <div className="sheet__hero">
        <div className="sheet__cover">
          <Cover entry={entry} full />
        </div>
        <div className="sheet__heroinfo">
          <div className="row">
            <StatusBadge entry={entry} />
            {duet && <Badge tone="p2">{t("sheet.duetParts")}</Badge>}
          </div>
          <h2 id="song-sheet-title" className="sheet__title">
            {h.title}
          </h2>
          <div className="sheet__artist">{h.artist}</div>
          <div className="muted">
            <span data-testid="sheet-duration">{fmtDuration(dur)}</span> · {t("common.lines", { count: entry.song.tracks[0]?.lines.length ?? 0 })}
            {h.language ? ` · ${h.language}` : ""}
          </div>
          <div className="row">
            <Button
              size="sm"
              variant="ghost"
              icon={previewing ? <IconPause /> : <IconPlay />}
              onClick={() => (previewing ? stopPreview() : schedulePreview(entry, 0))}
            >
              {previewing ? t("sheet.stopPreview") : t("sheet.preview")}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              icon={<IconWave />}
              onClick={() => {
                onClose();
                useRouter.getState().go({ name: "micCheck" });
              }}
            >
              {t("sheet.testMic")}
            </Button>
          </div>
          <div className="row">
            <Button
              size="sm"
              variant="ghost"
              className={fav ? "is-fav" : undefined}
              aria-pressed={fav}
              data-testid="sheet-fav"
              icon={<IconHeart filled={fav} />}
              onClick={() => {
                const on = useLibraryPrefs.getState().toggleFavourite(entry.id);
                toast(t(on ? "library.favAdded" : "library.favRemoved", { title: h.title }), "ok");
              }}
            >
              {fav ? t("library.removeFavourite") : t("library.addFavourite")}
            </Button>
            <Button size="sm" variant="ghost" icon={<IconPlaylist />} data-testid="sheet-playlist" onClick={() => setPicker(true)}>
              {t("library.addToPlaylist")}
              {inLists > 0 ? ` · ${inLists}` : ""}
            </Button>
          </div>
          <PlaylistPicker entry={entry} open={picker} onClose={() => setPicker(false)} />
        </div>
      </div>

      <div className="sheet__body">
        {entry.status === "needs-review" && (
          <div className="sheet__warn">{t("sheet.lowConfidence")}</div>
        )}
        <Tabs label={t("sheet.mode")} value={mode} onChange={setMode} options={modes} size="lg" />

        <div className="sheet__players">
          {drafts.slice(0, count).map((d, i) => (
            <div className="player-row" key={i} style={{ ["--c" as string]: PLAYER_COLORS[i] }}>
              <div className="player-row__head">
                <Avatar name={d.name} color={PLAYER_COLORS[i]} />
                <input
                  className="k-input player-row__name"
                  aria-label={t("sheet.playerName", { n: i + 1 })}
                  value={d.name}
                  maxLength={24}
                  onChange={(e) => update(i, { name: e.target.value })}
                />
                {mode === "duet" && <Badge tone={i === 0 ? "p1" : "p2"}>{entry.song.tracks[i]?.name || `P${i + 1}`}</Badge>}
              </div>
              <div className="player-row__opts">
                <Tabs
                  label={t("sheet.playerDifficulty", { n: i + 1 })}
                  value={d.difficulty}
                  onChange={(v) => update(i, { difficulty: v })}
                  options={DIFFICULTY_OPTIONS}
                  size="sm"
                  color={PLAYER_COLORS[i]}
                />
                <div className="player-row__mic">
                  <Select label={t("sheet.playerMic", { n: i + 1 })} hideLabel value={d.micDeviceId} options={micOptions(mics)} onChange={(v) => update(i, { micDeviceId: v })} />
                </div>
                <Tabs
                  label={t("sheet.playerChannel", { n: i + 1 })}
                  value={String(d.channel)}
                  onChange={(v) => update(i, { channel: Number(v) })}
                  options={CHANNEL_OPTIONS}
                  size="sm"
                  color={PLAYER_COLORS[i]}
                />
              </div>
            </div>
          ))}
          {picks.length > 0 && (
            <div className="row sheet__quickpick" data-testid="sheet-singers" role="group" aria-label={t("sheet.singers")}>
              <span className="muted">{t("sheet.singersLabel")}</span>
              {picks.map((p) => (
                <Button
                  key={p.key}
                  size="sm"
                  variant="ghost"
                  onClick={() => pick(p)}
                  title={p.songs ? t("sheet.sung", { songs: t("common.songs", { count: p.songs }) }) + (p.best ? t("sheet.sungBest", { title: p.best }) : "") : undefined}
                >
                  <span className="singer-chip">
                    <Avatar name={p.name} color={p.color} size="sm" /> {p.name}
                    {p.songs ? <span className="singer-chip__n">· {t("common.songs", { count: p.songs })}</span> : null}
                  </span>
                </Button>
              ))}
            </div>
          )}
        </div>

        <section className="hs-section" aria-labelledby="sheet-hs-title">
          <div className="hs-section__head" id="sheet-hs-title">
            <IconTrophy /> {t("scores.title")}
            {top[0] && <span className="muted hs-section__best">· {t("sheet.best", { score: fmtScore(top[0].score) })}</span>}
          </div>
          <HighScoreTable scores={top} />
        </section>
      </div>

      <div className="sheet__actions">
        <Button variant="primary" size="xl" icon={<IconMic />} onClick={sing} autoFocusNav>
          {t("sheet.sing")}
        </Button>
        <Button size="lg" variant="cyan" icon={<IconSparkle />} onClick={practice} data-testid="sheet-practice" title={t("sheet.practiceHint")}>
          {t("sheet.practice")}
        </Button>
        <Button
          size="lg"
          icon={<IconQueue />}
          onClick={() => {
            enqueue(entry.id, mode);
            toast(t("sheet.queued", { title: h.title }), "ok");
            onClose();
          }}
        >
          {t("sheet.addToQueue")}
        </Button>
        <Button
          size="lg"
          variant="ghost"
          icon={<IconEdit />}
          onClick={() => {
            onClose();
            openEditor(entry);
          }}
        >
          {t("sheet.editTiming")}
        </Button>
      </div>
    </div>
  );
}
