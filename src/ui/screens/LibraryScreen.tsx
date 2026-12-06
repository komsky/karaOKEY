import { useEffect, useMemo, useRef, useState } from "react";
import type { SongEntry } from "../../chart/types";
import { useLibraryStore, useSongDuration, fmtDuration, isDuet, filterSongs, libraryFocus } from "../../state/library";
import { useScoresLoaded } from "../../state/scores";
import { useRouter } from "../../state/router";
import { useParty } from "../../state/party";
import { Button, Tabs, Kbd, Badge } from "../components";
import { SongCard, StatusBadge } from "../SongCard";
import { SongSheet } from "./SongSheet";
import { Cover, useCoverUrl } from "../Cover";
import { IconImport, IconLink, IconSearch, IconPlay, IconParty, IconClose } from "../Icons";
import { usePreview } from "../preview";
import { focusEl } from "../nav";
import "./library.css";

type SortKey = "recent" | "title" | "artist" | "ready";

function sortSongs(list: SongEntry[], key: SortKey) {
  const s = list.slice();
  const t = (e: SongEntry) => e.song.header.title.toLocaleLowerCase();
  const a = (e: SongEntry) => e.song.header.artist.toLocaleLowerCase();
  switch (key) {
    case "title":
      return s.sort((x, y) => t(x).localeCompare(t(y)));
    case "artist":
      return s.sort((x, y) => a(x).localeCompare(a(y)) || t(x).localeCompare(t(y)));
    case "ready": {
      const rank = { ready: 0, "needs-review": 1, importing: 2, failed: 3 } as const;
      return s.sort((x, y) => rank[x.status] - rank[y.status] || t(x).localeCompare(t(y)));
    }
    case "recent":
    default:
      return s.sort((x, y) => (y.meta?.importedAt ?? "").localeCompare(x.meta?.importedAt ?? "") || t(x).localeCompare(t(y)));
  }
}

export function LibraryScreen() {
  const { songs, loading, error, refresh } = useLibraryStore();
  const go = useRouter((s) => s.go);
  const tab = useRouter((s) => s.tab);
  const partyQueue = useParty((s) => s.queue.length);
  const [q, setQ] = useState("");
  const [sort, setSort] = useState<SortKey>("recent");
  const [open, setOpen] = useState<SongEntry | null>(null);
  const [focused, setFocused] = useState<SongEntry | null>(null);
  const previewId = usePreview((s) => s.id);
  useScoresLoaded();

  const shown = useMemo(() => {
    return sortSongs(filterSongs(songs, q), sort);
  }, [songs, q, sort]);

  const spot = focused ?? shown[0];
  const gridRef = useRef<HTMLDivElement>(null);
  const hasSongs = shown.length > 0;
  // the card to land on: the song just sung / edited / browsed, else the first one (remote-friendly)
  const homeId = shown.some((e) => e.id === libraryFocus.songId) ? libraryFocus.songId : shown[0]?.id;
  useEffect(() => {
    if (!hasSongs) return;
    const a = document.activeElement;
    if (!a || a === document.body || ((a as HTMLElement).classList?.contains("search__input") && !q) || a.closest(".topbar")) {
      const grid = gridRef.current;
      const card = (homeId && grid?.querySelector<HTMLElement>(`.song-card[data-song-id="${CSS.escape(homeId)}"]`)) || grid?.querySelector<HTMLElement>(".song-card");
      if (card) focusEl(card);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasSongs]);
  const ready = songs.filter((s) => s.status === "ready").length;

  return (
    <div className="screen library">
      {spot && <Spotlight entry={spot} playing={previewId === spot.id} count={songs.length} ready={ready} />}

      <div className="library__bar">
        <div className="search">
          <IconSearch className="search__icon" />
          <input
            className="k-input search__input"
            type="search"
            placeholder="Search songs or artists"
            aria-label="Search songs"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape" && q) {
                e.preventDefault();
                setQ("");
              }
            }}
          />
          {q && (
            <button type="button" className="search__clear" aria-label="Clear search" onClick={() => setQ("")}>
              <IconClose />
            </button>
          )}
        </div>
        <Tabs
          label="Sort"
          value={sort}
          onChange={setSort}
          size="sm"
          color="var(--p2)"
          options={[
            { value: "recent", label: "Recent" },
            { value: "title", label: "Title" },
            { value: "artist", label: "Artist" },
            { value: "ready", label: "Ready first" },
          ]}
        />
        <div className="grow" />
        {partyQueue > 0 && (
          <Button variant="gold" icon={<IconParty />} onClick={() => tab({ name: "party" })}>
            Party queue · {partyQueue}
          </Button>
        )}
        <Button icon={<IconImport />} onClick={() => go({ name: "import", tab: "files" })}>
          Add songs
        </Button>
        <Button variant="cyan" icon={<IconLink />} onClick={() => go({ name: "import", tab: "suno" })}>
          Import from Suno
        </Button>
      </div>

      {error && (
        <div className="library__error">
          Could not read the library: {error}{" "}
          <Button size="sm" onClick={() => void refresh()}>
            Retry
          </Button>
        </div>
      )}

      {!loading && songs.length === 0 && !error && (
        <div className="empty">
          <h2>Your stage is empty</h2>
          <p>Import a Suno song or add an UltraStar folder to get the party started.</p>
          <div className="row">
            <Button variant="primary" size="lg" icon={<IconLink />} onClick={() => go({ name: "import", tab: "suno" })} autoFocusNav>
              Import from Suno
            </Button>
            <Button size="lg" icon={<IconImport />} onClick={() => go({ name: "import", tab: "files" })}>
              Add songs
            </Button>
          </div>
        </div>
      )}

      {songs.length > 0 && shown.length === 0 && <div className="empty">No songs match "{q}".</div>}

      <div className="song-grid" role="list" aria-label="Songs" ref={gridRef}>
        {loading && songs.length === 0
          ? Array.from({ length: 8 }, (_, i) => <div key={i} className="song-skel" />)
          : shown.map((e, i) => (
              <div
                role="listitem"
                key={e.id}
                onFocus={() => {
                  setFocused(e);
                  libraryFocus.songId = e.id;
                }}
                onMouseEnter={() => setFocused(e)}
              >
                <SongCard entry={e} autoFocusNav={homeId ? e.id === homeId : i === 0} onOpen={setOpen} />
              </div>
            ))}
      </div>

      <div className="keyhints">
        <span>
          <Kbd>Arrows</Kbd> browse
        </span>
        <span>
          <Kbd>Enter</Kbd> sing
        </span>
        <span>
          <Kbd>Esc</Kbd> back
        </span>
        <span>
          <Kbd>F11</Kbd> fullscreen
        </span>
      </div>

      <SongSheet entry={open} onClose={() => setOpen(null)} />
    </div>
  );
}

function Spotlight({ entry, playing, count, ready }: { entry: SongEntry; playing: boolean; count: number; ready: number }) {
  const url = useCoverUrl(entry);
  const h = entry.song.header;
  const lines = entry.song.tracks[0]?.lines.length ?? 0;
  const dur = useSongDuration(entry);
  const lyric = (entry.song.tracks[0]?.lines ?? [])
    .slice(0, 3)
    .map((l) => l.notes.map((n) => n.text.replace(/~/g, "")).join("").trim())
    .filter(Boolean);
  return (
    <section className="spotlight" aria-live="polite">
      <div className="spotlight__bg" style={url ? { backgroundImage: `url("${url}")` } : undefined} key={entry.id} />
      <div className="spotlight__art" key={"a" + entry.id}>
        <Cover entry={entry} />
      </div>
      <div className="spotlight__info" key={"i" + entry.id}>
        <div className="eyebrow">
          {count} songs · {ready} ready to sing
        </div>
        <h1 className="spotlight__title">{h.title}</h1>
        <div className="spotlight__artist">{h.artist}</div>
        <div className="row spotlight__tags">
          <StatusBadge entry={entry} />
          {isDuet(entry) && <Badge tone="p2">Duet</Badge>}
          {h.language && <Badge>{h.language}</Badge>}
          <span className="muted">
            {fmtDuration(dur)} · {lines} lines
            {entry.meta?.styleTags ? ` · ${entry.meta.styleTags}` : ""}
          </span>
        </div>
        <div className="spotlight__hint">
          {playing ? (
            <span className="spotlight__live">
              <IconPlay /> Previewing
            </span>
          ) : (
            <span className="muted">
              Press <Kbd>Enter</Kbd> to sing
            </span>
          )}
        </div>
      </div>
      {lyric.length > 0 && (
        <div className="spotlight__lyrics" key={"l" + entry.id} aria-hidden="true">
          {lyric.map((t, i) => (
            <p key={i} style={{ opacity: 1 - i * 0.28 }}>
              {t}
            </p>
          ))}
        </div>
      )}
    </section>
  );
}
