import { useEffect, useState } from "react";
import type { SongEntry } from "../../chart/types";
import type { Difficulty } from "../../score/types";
import { Modal, Button, Tabs, Badge, Select, Avatar } from "../components";
import { Cover } from "../Cover";
import { StatusBadge } from "../SongCard";
import { IconDuet, IconEdit, IconMic, IconQueue, IconSwords, IconPlay, IconPause, IconWave } from "../Icons";
import { useSettings } from "../../state/settings";
import { useParty, type SingMode, PLAYER_COLORS } from "../../state/party";
import { fmtDuration, isDuet, songDuration } from "../../state/library";
import { startQuickSing, openEditor } from "../../state/flow";
import { useRouter } from "../../state/router";
import { toast } from "../../state/toasts";
import { useMics, micOptions, DIFFICULTY_OPTIONS, CHANNEL_OPTIONS } from "../hooks";
import { schedulePreview, stopPreview, usePreview } from "../preview";
import type { PlayerSetup } from "../deps";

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
  const settings = useSettings();
  const partyPlayers = useParty((s) => s.players);
  const enqueue = useParty((s) => s.enqueue);
  const { mics } = useMics();
  const duet = isDuet(entry);
  const [mode, setMode] = useState<SingMode>("solo");
  const previewing = usePreview((s) => s.id === entry.id);
  const [drafts, setDrafts] = useState<Draft[]>(() => [
    {
      name: settings.playerName || "Singer 1",
      difficulty: settings.defaultDifficulty,
      micDeviceId: settings.micDeviceId ?? "default",
      channel: settings.micChannel,
    },
    {
      name: partyPlayers[1]?.name ?? "Singer 2",
      difficulty: settings.defaultDifficulty,
      micDeviceId: settings.micDeviceId ?? "default",
      channel: settings.micChannel === 0 ? 1 : 0,
    },
  ]);
  useEffect(() => () => stopPreview(), []);

  const count = mode === "solo" ? 1 : 2;
  const h = entry.song.header;
  const update = (i: number, patch: Partial<Draft>) => setDrafts((d) => d.map((x, j) => (j === i ? { ...x, ...patch } : x)));

  const sing = () => {
    const players: PlayerSetup[] = drafts.slice(0, count).map((d, i) => ({
      name: d.name.trim() || `Singer ${i + 1}`,
      color: PLAYER_COLORS[i],
      difficulty: d.difficulty,
      micDeviceId: d.micDeviceId === "default" ? undefined : d.micDeviceId,
      channel: d.channel,
      trackIndex: mode === "duet" ? i : 0,
    }));
    // remember singer 1 for next time
    if (drafts[0].name.trim()) settings.set("playerName", drafts[0].name.trim());
    if (drafts[0].micDeviceId !== (settings.micDeviceId ?? "default"))
      settings.set("micDeviceId", drafts[0].micDeviceId === "default" ? undefined : drafts[0].micDeviceId);
    if (drafts[0].channel !== settings.micChannel) settings.set("micChannel", drafts[0].channel);
    onClose();
    startQuickSing(entry, players);
  };

  const modes = [
    { value: "solo" as const, label: "Sing solo", icon: <IconMic /> },
    { value: "duel" as const, label: "Duel", icon: <IconSwords /> },
    ...(duet ? [{ value: "duet" as const, label: "Duet", icon: <IconDuet /> }] : []),
  ];

  return (
    <div className="sheet">
      <div className="sheet__hero">
        <div className="sheet__cover">
          <Cover entry={entry} />
        </div>
        <div className="sheet__heroinfo">
          <div className="row">
            <StatusBadge entry={entry} />
            {duet && <Badge tone="p2">Duet · 2 parts</Badge>}
          </div>
          <h2 id="song-sheet-title" className="sheet__title">
            {h.title}
          </h2>
          <div className="sheet__artist">{h.artist}</div>
          <div className="muted">
            {fmtDuration(songDuration(entry))} · {entry.song.tracks[0]?.lines.length ?? 0} lines
            {h.language ? ` · ${h.language}` : ""}
          </div>
          <div className="row">
            <Button
              size="sm"
              variant="ghost"
              icon={previewing ? <IconPause /> : <IconPlay />}
              onClick={() => (previewing ? stopPreview() : schedulePreview(entry, 0))}
            >
              {previewing ? "Stop preview" : "Preview"}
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
              Test mic
            </Button>
          </div>
        </div>
      </div>

      <div className="sheet__body">
        {entry.status === "needs-review" && (
          <div className="sheet__warn">Some words were timed with low confidence. It's singable, but a 2-minute pass in the editor makes it shine.</div>
        )}
        <Tabs label="Mode" value={mode} onChange={setMode} options={modes} size="lg" />

        <div className="sheet__players">
          {drafts.slice(0, count).map((d, i) => (
            <div className="player-row" key={i} style={{ ["--c" as string]: PLAYER_COLORS[i] }}>
              <div className="player-row__head">
                <Avatar name={d.name} color={PLAYER_COLORS[i]} />
                <input
                  className="k-input player-row__name"
                  aria-label={`Player ${i + 1} name`}
                  value={d.name}
                  maxLength={24}
                  onChange={(e) => update(i, { name: e.target.value })}
                />
                {mode === "duet" && <Badge tone={i === 0 ? "p1" : "p2"}>{entry.song.tracks[i]?.name || `P${i + 1}`}</Badge>}
              </div>
              <div className="player-row__opts">
                <Tabs
                  label={`Player ${i + 1} difficulty`}
                  value={d.difficulty}
                  onChange={(v) => update(i, { difficulty: v })}
                  options={DIFFICULTY_OPTIONS}
                  size="sm"
                  color={PLAYER_COLORS[i]}
                />
                <div className="player-row__mic">
                  <Select label={`Player ${i + 1} mic`} hideLabel value={d.micDeviceId} options={micOptions(mics)} onChange={(v) => update(i, { micDeviceId: v })} />
                </div>
                <Tabs
                  label={`Player ${i + 1} mic channel`}
                  value={String(d.channel)}
                  onChange={(v) => update(i, { channel: Number(v) })}
                  options={CHANNEL_OPTIONS}
                  size="sm"
                  color={PLAYER_COLORS[i]}
                />
              </div>
            </div>
          ))}
          {partyPlayers.length > 0 && (
            <div className="row sheet__quickpick">
              <span className="muted">Party singers:</span>
              {partyPlayers.map((p) => (
                <Button
                  key={p.id}
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    const slot = drafts.slice(0, count).findIndex((d) => d.name === p.name) >= 0 ? -1 : count === 1 ? 0 : drafts[0].name === p.name ? 1 : 0;
                    if (slot >= 0) update(slot, { name: p.name, difficulty: p.difficulty, micDeviceId: p.micDeviceId ?? "default", channel: p.channel });
                  }}
                >
                  <Avatar name={p.name} color={p.color} size="sm" /> {p.name}
                </Button>
              ))}
            </div>
          )}
        </div>
      </div>

      <div className="sheet__actions">
        <Button variant="primary" size="xl" icon={<IconMic />} onClick={sing} autoFocusNav>
          Sing
        </Button>
        <Button
          size="lg"
          icon={<IconQueue />}
          onClick={() => {
            enqueue(entry.id, mode);
            toast(`Added "${h.title}" to the party queue`, "ok");
            onClose();
          }}
        >
          Add to party queue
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
          Edit timing
        </Button>
      </div>
    </div>
  );
}
