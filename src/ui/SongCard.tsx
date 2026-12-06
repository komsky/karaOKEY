import { memo } from "react";
import type { SongEntry } from "../chart/types";
import { Cover } from "./Cover";
import { Badge, cx } from "./components";
import { IconPlay } from "./Icons";
import { fmtDuration, isDuet, useSongDuration } from "../state/library";
import { useScores } from "../state/scores";
import { BestBadge } from "./Scores";
import { schedulePreview, stopPreview, usePreview } from "./preview";
import { useT, type MsgKey } from "../i18n";

const STATUS_KEY: Record<SongEntry["status"], MsgKey> = { ready: "status.ready", "needs-review": "status.needsReview", importing: "status.importing", failed: "status.failed" };

export function StatusBadge({ entry }: { entry: SongEntry }) {
  const t = useT();
  switch (entry.status) {
    case "ready":
      return <Badge tone="ok">{t("status.ready")}</Badge>;
    case "needs-review":
      return <Badge tone="amber">{t("status.needsReview")}</Badge>;
    case "importing":
      return <Badge tone="p2">{t("status.importing")}</Badge>;
    case "failed":
      return <Badge tone="danger">{t("status.failed")}</Badge>;
  }
}

export const SongCard = memo(function SongCard({ entry, onOpen, autoFocusNav }: { entry: SongEntry; onOpen: (e: SongEntry) => void; autoFocusNav?: boolean }) {
  const previewing = usePreview((s) => s.id === entry.id);
  const t = useT();
  const h = entry.song.header;
  const dur = useSongDuration(entry);
  const best = useScores((s) => s.bySong[entry.id]?.[0]?.score);
  return (
    <button
      type="button"
      className={cx("song-card", previewing && "is-previewing")}
      data-autofocus={autoFocusNav ? "" : undefined}
      data-song-id={entry.id}
      onClick={() => onOpen(entry)}
      onFocus={() => schedulePreview(entry)}
      onBlur={stopPreview}
      onMouseEnter={() => schedulePreview(entry, 900)}
      onMouseLeave={stopPreview}
      aria-label={t("card.aria", { title: h.title, artist: h.artist, status: t(STATUS_KEY[entry.status]).toLowerCase(), best: best ? t("card.ariaBest", { score: best }) : "" })}
    >
      <div className="song-card__art">
        <Cover entry={entry} />
        <div className="song-card__shade" />
        <div className="song-card__badges">
          <StatusBadge entry={entry} />
          {isDuet(entry) && <Badge tone="p2">{t("common.duet")}</Badge>}
        </div>
        <div className="song-card__eq" aria-hidden="true">
          <i />
          <i />
          <i />
          <i />
        </div>
        {best ? (
          <div className="song-card__best">
            <BestBadge score={best} />
          </div>
        ) : null}
        <div className="song-card__play" aria-hidden="true">
          <IconPlay size="1.4rem" />
        </div>
      </div>
      <div className="song-card__meta">
        <div className="song-card__title">{h.title}</div>
        <div className="song-card__sub">
          <span>{h.artist}</span>
          <span data-testid="card-duration">{fmtDuration(dur)}</span>
        </div>
      </div>
    </button>
  );
});
