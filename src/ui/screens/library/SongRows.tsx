/**
 * "Continue where you left off" and "Most sung tonight": horizontal carousels of compact tiles above the
 * grid. Left/Right move along a row (spatial nav; the row scrolls the focused tile into view), Up/Down move
 * between rows and the grid. Shown only when there is history and no search/filter/playlist is active.
 */
import { memo } from "react";
import type { SongEntry } from "../../../chart/types";
import { Cover } from "../../Cover";
import { useT, getLang, locale } from "../../../i18n";
import { schedulePreview, stopPreview } from "../../preview";
import { IconHeart } from "./icons";

export interface RowItem {
  entry: SongEntry;
  /** small line under the artist */
  note: string;
  fav?: boolean;
}

export function SongRow({ title, id, items, onOpen, onFocusSong }: { title: string; id: string; items: RowItem[]; onOpen(e: SongEntry): void; onFocusSong(e: SongEntry): void }) {
  if (!items.length) return null;
  return (
    <section className="song-row" aria-labelledby={id} data-testid={id}>
      <h2 className="song-row__title" id={id}>
        {title}
      </h2>
      <div className="song-row__track" role="list" aria-labelledby={id}>
        {items.map((it) => (
          <div role="listitem" key={it.entry.id} className="song-row__item">
            <RowTile item={it} onOpen={onOpen} onFocusSong={onFocusSong} />
          </div>
        ))}
      </div>
    </section>
  );
}

const RowTile = memo(function RowTile({ item, onOpen, onFocusSong }: { item: RowItem; onOpen(e: SongEntry): void; onFocusSong(e: SongEntry): void }) {
  const t = useT();
  const { entry } = item;
  const h = entry.song.header;
  return (
    <button
      type="button"
      className="row-tile song-card--tile"
      data-song-id={entry.id}
      aria-label={`${t("card.aria", { title: h.title, artist: h.artist, status: item.note, best: "" })}${item.fav ? t("library.cardFav") : ""}`}
      onClick={() => onOpen(entry)}
      onFocus={() => {
        onFocusSong(entry);
        schedulePreview(entry);
      }}
      onBlur={stopPreview}
    >
      <span className="row-tile__art">
        <Cover entry={entry} />
      </span>
      <span className="row-tile__meta">
        <span className="row-tile__title">{h.title}</span>
        <span className="row-tile__artist">{h.artist}</span>
        <span className="row-tile__note">
          {item.fav && <IconHeart filled size="0.9em" className="row-tile__fav" />} {item.note}
        </span>
      </span>
    </button>
  );
});

/** "5 minutes ago" / "wczoraj" in the UI language. */
export function relativeTime(at: number, now = Date.now()): string {
  const rtf = new Intl.RelativeTimeFormat(locale(getLang()), { numeric: "auto" });
  const s = Math.round((at - now) / 1000);
  const abs = Math.abs(s);
  if (abs < 60) return rtf.format(Math.round(s), "second");
  if (abs < 3600) return rtf.format(Math.round(s / 60), "minute");
  if (abs < 86400) return rtf.format(Math.round(s / 3600), "hour");
  if (abs < 86400 * 30) return rtf.format(Math.round(s / 86400), "day");
  return rtf.format(Math.round(s / (86400 * 30)), "month");
}
