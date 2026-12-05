import { memo } from "react";
import type { SongEntry } from "../chart/types";
import { Cover } from "./Cover";
import { Badge, cx } from "./components";
import { IconPlay } from "./Icons";
import { fmtDuration, isDuet, songDuration } from "../state/library";
import { schedulePreview, stopPreview, usePreview } from "./preview";

export function StatusBadge({ entry }: { entry: SongEntry }) {
  switch (entry.status) {
    case "ready":
      return <Badge tone="ok">Ready</Badge>;
    case "needs-review":
      return <Badge tone="amber">Needs review</Badge>;
    case "importing":
      return <Badge tone="p2">Importing</Badge>;
    case "failed":
      return <Badge tone="danger">Failed</Badge>;
  }
}

export const SongCard = memo(function SongCard({ entry, onOpen, autoFocusNav }: { entry: SongEntry; onOpen: (e: SongEntry) => void; autoFocusNav?: boolean }) {
  const previewing = usePreview((s) => s.id === entry.id);
  const h = entry.song.header;
  return (
    <button
      type="button"
      className={cx("song-card", previewing && "is-previewing")}
      data-autofocus={autoFocusNav ? "" : undefined}
      onClick={() => onOpen(entry)}
      onFocus={() => schedulePreview(entry)}
      onBlur={stopPreview}
      onMouseEnter={() => schedulePreview(entry, 900)}
      onMouseLeave={stopPreview}
      aria-label={`${h.title} by ${h.artist}, ${entry.status === "needs-review" ? "needs review" : entry.status}`}
    >
      <div className="song-card__art">
        <Cover entry={entry} />
        <div className="song-card__shade" />
        <div className="song-card__badges">
          <StatusBadge entry={entry} />
          {isDuet(entry) && <Badge tone="p2">Duet</Badge>}
        </div>
        <div className="song-card__eq" aria-hidden="true">
          <i />
          <i />
          <i />
          <i />
        </div>
        <div className="song-card__play" aria-hidden="true">
          <IconPlay size="1.4rem" />
        </div>
      </div>
      <div className="song-card__meta">
        <div className="song-card__title">{h.title}</div>
        <div className="song-card__sub">
          <span>{h.artist}</span>
          <span>{fmtDuration(songDuration(entry))}</span>
        </div>
      </div>
    </button>
  );
});
