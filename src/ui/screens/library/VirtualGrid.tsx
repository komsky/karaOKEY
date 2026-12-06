/**
 * Windowed song grid: only the rows near the viewport (plus the row of the focused card) are in the DOM,
 * absolutely positioned inside a spacer of the full height. Columns follow the same rule as the old CSS
 * grid (auto-fill, min 13.5rem). Spatial arrow navigation keeps working because the rows around the
 * focused card are always rendered; Left / Right wrap at the row ends; Home / End jump to the first / last song (PageUp / PageDown stay
 * the app-wide tab switch used by remotes and gamepad shoulder buttons).
 */
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { SongEntry } from "../../../chart/types";
import { SongCard } from "../../SongCard";
import { focusEl } from "../../nav";

const MIN_COL_REM = 13.5;
const GAP_X_REM = 1.6;
const GAP_Y_REM = 2;
const OVERSCAN = 2;

interface Layout {
  cols: number;
  colW: number;
  rowH: number;
  gapX: number;
  /** visible row range (inclusive), before overscan */
  first: number;
  last: number;
}

function scrollParent(el: HTMLElement | null): HTMLElement {
  for (let p = el?.parentElement; p; p = p.parentElement) {
    const o = getComputedStyle(p).overflowY;
    if (o === "auto" || o === "scroll") return p;
  }
  return document.scrollingElement as HTMLElement;
}

const remPx = () => parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;

export interface VirtualGridProps {
  songs: SongEntry[];
  label: string;
  homeId?: string;
  onOpen(e: SongEntry): void;
  onFocusSong(e: SongEntry): void;
  onHoverSong(e: SongEntry): void;
  /** extra key handling for a focused card (favourite, reorder); return true when handled */
  onCardKey?(e: React.KeyboardEvent, entry: SongEntry, index: number): boolean;
}

export function VirtualGrid({ songs, label, homeId, onOpen, onFocusSong, onHoverSong, onCardKey }: VirtualGridProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [lay, setLay] = useState<Layout>({ cols: 6, colW: 240, rowH: 330, gapX: 26, first: 0, last: 3 });
  const layRef = useRef(lay);
  layRef.current = lay;
  const [focusIdx, setFocusIdx] = useState(() => Math.max(0, songs.findIndex((s) => s.id === homeId)));
  const pendingFocus = useRef<number | null>(null);
  const measuredH = useRef(0);

  const rows = Math.ceil(songs.length / lay.cols);
  const totalH = rows > 0 ? rows * lay.rowH - remPx() * GAP_Y_REM : 0;

  /** recompute columns / visible rows from the DOM; only sets state when something changed */
  const measure = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const sc = scrollParent(el);
    const rem = remPx();
    const gapX = GAP_X_REM * rem;
    const gapY = GAP_Y_REM * rem;
    const W = el.clientWidth;
    const cols = Math.max(1, Math.floor((W + gapX) / (MIN_COL_REM * rem + gapX)));
    const colW = (W - gapX * (cols - 1)) / cols;
    // card height = square art + meta; measured from a rendered card, estimated until then
    const cardH = measuredH.current > 0 ? measuredH.current : colW + 3.6 * rem;
    const rowH = cardH + gapY;
    const scRect = sc === document.scrollingElement ? { top: 0, height: window.innerHeight } : sc.getBoundingClientRect();
    const top = el.getBoundingClientRect().top - scRect.top; // grid top relative to the viewport of the scroller
    const first = Math.max(0, Math.floor(-top / rowH));
    const last = Math.max(first, Math.floor((scRect.height - top) / rowH));
    const p = layRef.current;
    if (p.cols !== cols || Math.abs(p.colW - colW) > 0.5 || Math.abs(p.rowH - rowH) > 0.5 || p.first !== first || p.last !== last || p.gapX !== gapX)
      setLay({ cols, colW, rowH, gapX, first, last });
  }, []);

  // scroll + resize listeners (rAF-throttled)
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const sc = scrollParent(el);
    const target: HTMLElement | Window = sc === document.scrollingElement ? window : sc;
    let raf = 0;
    const onScroll = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        measure();
      });
    };
    target.addEventListener("scroll", onScroll, { passive: true });
    const ro = new ResizeObserver(onScroll);
    ro.observe(el);
    if (sc !== document.scrollingElement) ro.observe(sc);
    measure();
    return () => {
      cancelAnimationFrame(raf);
      target.removeEventListener("scroll", onScroll);
      ro.disconnect();
    };
  }, [measure]);

  // the list changed (filter / sort / playlist): re-measure, keep focus index in range
  useLayoutEffect(() => {
    measure();
    setFocusIdx((i) => Math.min(i, Math.max(0, songs.length - 1)));
  }, [songs, measure]);

  // measure the real card height once a card is in the DOM (fonts / scale changes re-run via ResizeObserver)
  useLayoutEffect(() => {
    const card = ref.current?.querySelector<HTMLElement>(".vgrid__item");
    if (!card) return;
    const h = card.offsetHeight;
    if (h > 0 && Math.abs(h - measuredH.current) > 0.5) {
      measuredH.current = h;
      measure();
    }
  });

  // indexes to render: visible rows + overscan, plus the rows around the focused card
  const items = useMemo(() => {
    const { cols } = lay;
    const r0 = Math.max(0, lay.first - OVERSCAN);
    const r1 = Math.min(rows - 1, lay.last + OVERSCAN);
    const set = new Set<number>();
    for (let r = r0; r <= r1; r++) for (let c = 0; c < cols; c++) set.add(r * cols + c);
    const fr = Math.floor(focusIdx / cols);
    for (let r = Math.max(0, fr - 1); r <= Math.min(rows - 1, fr + 1); r++) for (let c = 0; c < cols; c++) set.add(r * cols + c);
    return [...set].filter((i) => i < songs.length).sort((a, b) => a - b);
  }, [lay, rows, focusIdx, songs.length]);

  // focus a card by index after it has been rendered
  const focusIndex = useCallback(
    (i: number, instant = false) => {
      const idx = Math.max(0, Math.min(songs.length - 1, i));
      pendingFocus.current = idx;
      setFocusIdx(idx);
      // scroll the target row into view first so the window follows
      const el = ref.current;
      if (el && instant) {
        const sc = scrollParent(el);
        const rowTop = el.getBoundingClientRect().top + Math.floor(idx / layRef.current.cols) * layRef.current.rowH;
        const scTop = sc === document.scrollingElement ? 0 : sc.getBoundingClientRect().top;
        const h = sc === document.scrollingElement ? window.innerHeight : sc.clientHeight;
        const y = rowTop - scTop;
        if (y < 0 || y + layRef.current.rowH > h) sc.scrollBy({ top: y - h / 3, behavior: "auto" });
      }
    },
    [songs.length],
  );
  useEffect(() => {
    const i = pendingFocus.current;
    if (i === null) return;
    const card = ref.current?.querySelector<HTMLElement>(`.vgrid__item[data-index="${i}"] .song-card`);
    if (card) {
      pendingFocus.current = null;
      focusEl(card);
    }
  });

  const onKeyDown = (e: React.KeyboardEvent) => {
    const item = (e.target as HTMLElement).closest<HTMLElement>(".vgrid__item");
    if (!item || !(e.target as HTMLElement).classList.contains("song-card")) return;
    const i = Number(item.dataset.index);
    const entry = songs[i];
    if (!entry) return;
    if (onCardKey?.(e, entry, i)) return;
    let to: number | null = null;
    const { cols } = layRef.current;
    const plain = !e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey;
    // row ends wrap to the previous / next row instead of jumping out of the grid sideways
    if (plain && e.key === "ArrowLeft" && i % cols === 0) {
      e.preventDefault();
      if (i > 0) focusIndex(i - 1, true);
      return;
    }
    if (plain && e.key === "ArrowRight" && (i % cols === cols - 1 || i === songs.length - 1)) {
      e.preventDefault();
      if (i < songs.length - 1) focusIndex(i + 1, true);
      return;
    }
    if (e.key === "Home") to = 0;
    else if (e.key === "End") to = songs.length - 1;
    if (to === null || e.altKey || e.metaKey || e.shiftKey) return;
    e.preventDefault();
    focusIndex(to, true);
  };

  const onFocusCapture = (e: React.FocusEvent) => {
    const item = (e.target as HTMLElement).closest<HTMLElement>(".vgrid__item");
    if (!item) return;
    const i = Number(item.dataset.index);
    if (i !== focusIdx) setFocusIdx(i);
    const entry = songs[i];
    if (entry) onFocusSong(entry);
  };

  return (
    <div className="vgrid" ref={ref} style={{ height: totalH }} onKeyDown={onKeyDown} onFocus={onFocusCapture} data-testid="song-grid" data-count={songs.length}>
      <div className="vgrid__list" role="list" aria-label={label}>
        {items.map((i) => {
          const entry = songs[i]!;
          const r = Math.floor(i / lay.cols);
          const c = i % lay.cols;
          return (
            <GridItem
              key={entry.id}
              entry={entry}
              index={i}
              total={songs.length}
              x={c * (lay.colW + lay.gapX)}
              y={r * lay.rowH}
              w={lay.colW}
              autoFocus={homeId ? entry.id === homeId : i === 0}
              onOpen={onOpen}
              onHover={onHoverSong}
            />
          );
        })}
      </div>
    </div>
  );
}

const GridItem = memo(function GridItem({
  entry,
  index,
  total,
  x,
  y,
  w,
  autoFocus,
  onOpen,
  onHover,
}: {
  entry: SongEntry;
  index: number;
  total: number;
  x: number;
  y: number;
  w: number;
  autoFocus: boolean;
  onOpen(e: SongEntry): void;
  onHover(e: SongEntry): void;
}) {
  return (
    <div
      role="listitem"
      className="vgrid__item"
      data-index={index}
      aria-posinset={index + 1}
      aria-setsize={total}
      style={{ width: w, transform: `translate(${x}px, ${y}px)` }}
      onMouseEnter={() => onHover(entry)}
    >
      <SongCard entry={entry} autoFocusNav={autoFocus} onOpen={onOpen} />
    </div>
  );
});
