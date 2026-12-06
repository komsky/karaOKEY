import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SongEntry } from "../../chart/types";
import { useLibraryStore, useSongDuration, fmtDuration, isDuet, filterSongs, libraryFocus } from "../../state/library";
import { useScoresLoaded } from "../../state/scores";
import { useRouter } from "../../state/router";
import { useParty } from "../../state/party";
import { useLibraryPrefs, useSongFacts } from "../../state/libraryPrefs";
import { toast } from "../../state/toasts";
import { applyFilters, continueRow, filterCounts, mostSungTonight, normLanguage, playlistSongs, sortSongs, type FilterKey, type SortKey } from "../../library";
import { cachedGenerated, getGenerated } from "../../library/covers";
import { Button, Tabs, Kbd, Badge, cx } from "../components";
import { StatusBadge } from "../SongCard";
import { SongSheet } from "./SongSheet";
import { Cover, useCoverUrl } from "../Cover";
import { IconImport, IconLink, IconSearch, IconPlay, IconParty, IconClose, IconPlus, IconEdit, IconTrash } from "../Icons";
import { usePreview } from "../preview";
import { focusEl } from "../nav";
import { VirtualGrid } from "./library/VirtualGrid";
import { SongRow, relativeTime, type RowItem } from "./library/SongRows";
import { DeletePlaylistDialog, PlaylistNameDialog } from "./library/PlaylistDialogs";
import { IconHeart, IconPlaylist } from "./library/icons";
import "./library.css";
import { useT, type MsgKey } from "../../i18n";

const FILTER_LABEL: Record<FilterKey, MsgKey> = {
  favourites: "library.filterFavourites",
  duets: "library.filterDuets",
  pl: "library.filterPolish",
  en: "library.filterEnglish",
  neverSung: "library.filterNeverSung",
  needsReview: "library.filterNeedsReview",
};
const FILTER_ORDER: FilterKey[] = ["favourites", "duets", "pl", "en", "neverSung", "needsReview"];

/** time the first grid paint after the songs arrive (perf check; see library/index.ts libraryPerf) */
const perf = (typeof window !== "undefined" ? ((window as unknown as { __karaokeyPerf?: Record<string, number> }).__karaokeyPerf ??= {}) : {}) as Record<string, number>;

export function LibraryScreen() {
  const { songs, loading, error, refresh } = useLibraryStore();
  const t = useT();
  const go = useRouter((s) => s.go);
  const tab = useRouter((s) => s.tab);
  const partyQueue = useParty((s) => s.queue.length);
  const view = useLibraryPrefs((s) => s.view);
  const playlists = useLibraryPrefs((s) => s.playlists);
  const history = useLibraryPrefs((s) => s.history);
  const prefsLoaded = useLibraryPrefs((s) => s.loaded);
  const facts = useSongFacts();
  const [q, setQ] = useState("");
  const [open, setOpen] = useState<SongEntry | null>(null);
  const [focused, setFocused] = useState<SongEntry | null>(null);
  const [dialog, setDialog] = useState<null | "new" | "rename" | "delete">(null);
  const previewId = usePreview((s) => s.id);
  useScoresLoaded();
  useEffect(() => {
    void useLibraryPrefs.getState().load();
  }, []);

  const playlist = view.playlistId ? playlists.find((p) => p.id === view.playlistId) : undefined;
  const sort = view.sort;

  const shown = useMemo(() => {
    const base = playlist ? playlistSongs(playlist, songs) : songs;
    const filtered = applyFilters(filterSongs(base, q), view.filters, facts);
    return playlist ? filtered : sortSongs(filtered, sort, facts);
  }, [songs, q, sort, view.filters, facts, playlist]);
  const counts = useMemo(() => filterCounts(filterSongs(playlist ? playlistSongs(playlist, songs) : songs, q), view.filters, facts), [songs, q, view.filters, facts, playlist]);

  const showRows = !q && !view.filters.length && !playlist;
  const now = useMemo(() => Date.now(), [history]); // eslint-disable-line react-hooks/exhaustive-deps
  const favSet = facts.favourites;
  const contItems: RowItem[] = useMemo(
    () => (showRows ? continueRow(songs, history).map((entry) => ({ entry, note: t("library.lastSung", { when: relativeTime(history[entry.id]!.lastAt, now) }), fav: favSet.has(entry.id) })) : []),
    [showRows, songs, history, now, favSet, t],
  );
  const tonightItems: RowItem[] = useMemo(
    () => (showRows ? mostSungTonight(songs, history, now).map(({ entry, plays }) => ({ entry, note: t("library.timesTonight", { count: plays }), fav: favSet.has(entry.id) })) : []),
    [showRows, songs, history, now, favSet, t],
  );

  // the spotlight follows focus, but never shows a song the current filter / playlist has hidden
  const spot = useMemo(() => (focused && shown.some((e) => e.id === focused.id) ? focused : shown[0]), [focused, shown]);
  const rootRef = useRef<HTMLDivElement>(null);
  const hasSongs = shown.length > 0;
  // the card to land on: the song just sung / edited / browsed, else the first one (remote-friendly)
  const homeId = shown.some((e) => e.id === libraryFocus.songId) ? libraryFocus.songId : shown[0]?.id;
  useEffect(() => {
    if (!hasSongs) return;
    const a = document.activeElement;
    if (!a || a === document.body || ((a as HTMLElement).classList?.contains("search__input") && !q) || a.closest(".topbar")) {
      const grid = rootRef.current?.querySelector<HTMLElement>(".vgrid");
      const card = (homeId && grid?.querySelector<HTMLElement>(`.song-card[data-song-id="${CSS.escape(homeId)}"]`)) || grid?.querySelector<HTMLElement>(".song-card");
      if (card) focusEl(card);
    }
    if (perf.gridRenderMs === undefined && perf.listSongsMs !== undefined) {
      performance.mark?.("kk:library-interactive");
      const t0 = perf.listSongsDoneAt ?? performance.now();
      // rAF + a macrotask after it ~ the first frame with the grid painted
      requestAnimationFrame(() => setTimeout(() => (perf.gridPaintMs = Math.round((performance.now() - t0) * 10) / 10), 0));
      perf.gridRenderMs = Math.round((performance.now() - t0) * 10) / 10;
      perf.gridItems = rootRef.current?.querySelectorAll(".vgrid__item").length ?? 0;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasSongs]);
  const ready = songs.filter((s) => s.status === "ready").length;

  const onFocusSong = useCallback((e: SongEntry) => {
    setFocused(e);
    libraryFocus.songId = e.id;
  }, []);
  const onHoverSong = useCallback((e: SongEntry) => setFocused(e), []);

  const toggleFav = useCallback(
    (e: SongEntry) => {
      const on = useLibraryPrefs.getState().toggleFavourite(e.id);
      toast(t(on ? "library.favAdded" : "library.favRemoved", { title: e.song.header.title }), "ok");
    },
    [t],
  );

  /** F = favourite; in a playlist, Shift+Left/Right (or Up/Down) reorders */
  const onCardKey = useCallback(
    (ev: React.KeyboardEvent, entry: SongEntry) => {
      if ((ev.key === "f" || ev.key === "F") && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
        ev.preventDefault();
        toggleFav(entry);
        return true;
      }
      if (playlist && ev.shiftKey && (ev.key === "ArrowLeft" || ev.key === "ArrowRight" || ev.key === "ArrowUp" || ev.key === "ArrowDown")) {
        ev.preventDefault();
        const delta = ev.key === "ArrowLeft" || ev.key === "ArrowUp" ? -1 : 1;
        useLibraryPrefs.getState().moveInPlaylist(playlist.id, entry.id, delta);
        // keep focus on the moved card once it re-renders at its new place
        requestAnimationFrame(() => {
          const el = rootRef.current?.querySelector<HTMLElement>(`.vgrid .song-card[data-song-id="${CSS.escape(entry.id)}"]`);
          if (el) focusEl(el);
        });
        return true;
      }
      return false;
    },
    [toggleFav, playlist],
  );

  const queuePlaylist = () => {
    if (!playlist) return;
    const list = playlistSongs(playlist, songs);
    const enqueue = useParty.getState().enqueue;
    list.forEach((e) => enqueue(e.id, "solo"));
    toast(t("library.queuedPlaylist", { count: list.length, name: playlist.name }), "ok");
    tab({ name: "party" });
  };

  const setSort = (s: SortKey) => useLibraryPrefs.getState().setView({ sort: s });
  const selectPlaylist = (id?: string) => useLibraryPrefs.getState().setView({ playlistId: id });

  return (
    <div
      className="screen library"
      ref={rootRef}
      onKeyDown={(e) => {
        // F on a carousel tile toggles the favourite too
        const el = e.target as HTMLElement;
        if ((e.key === "f" || e.key === "F") && el.classList.contains("row-tile") && !e.ctrlKey && !e.metaKey && !e.altKey) {
          const s = songs.find((x) => x.id === el.dataset.songId);
          if (s) {
            e.preventDefault();
            toggleFav(s);
          }
        }
      }}
    >
      {spot && <Spotlight entry={spot} playing={previewId === spot.id} count={songs.length} ready={ready} fav={favSet.has(spot.id)} />}

      <div className="library__bar">
        <div className="search">
          <IconSearch className="search__icon" />
          <input
            className="k-input search__input"
            type="search"
            placeholder={t("lib.searchPlaceholder")}
            aria-label={t("lib.searchAria")}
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
            <button type="button" className="search__clear" aria-label={t("lib.clearSearch")} onClick={() => setQ("")}>
              <IconClose />
            </button>
          )}
        </div>
        {!playlist && (
          <Tabs
            label={t("lib.sort")}
            value={sort}
            onChange={setSort}
            size="sm"
            color="var(--p2)"
            options={[
              { value: "recent", label: t("lib.sortRecent") },
              { value: "mostSung", label: t("library.sortMostSung") },
              { value: "bestScore", label: t("library.sortBest") },
              { value: "title", label: t("lib.sortTitle") },
              { value: "artist", label: t("lib.sortArtist") },
            ]}
          />
        )}
        <div className="grow" />
        {partyQueue > 0 && (
          <Button variant="gold" icon={<IconParty />} onClick={() => tab({ name: "party" })}>
            {t("lib.partyQueue", { n: partyQueue })}
          </Button>
        )}
        <Button icon={<IconImport />} onClick={() => go({ name: "import", tab: "files" })}>
          {t("nav.import")}
        </Button>
        <Button variant="cyan" icon={<IconLink />} onClick={() => go({ name: "import", tab: "suno" })}>
          {t("lib.importSuno")}
        </Button>
      </div>

      {songs.length > 0 && (
        <div className="library__organize">
          <div className="chips" role="group" aria-label={t("library.filters")}>
            {FILTER_ORDER.map((k) => {
              const on = view.filters.includes(k);
              return (
                <button
                  key={k}
                  type="button"
                  className={cx("chip", on && "is-on", k === "favourites" && "chip--fav")}
                  aria-pressed={on}
                  data-filter={k}
                  disabled={!on && counts[k] === 0}
                  onClick={() => useLibraryPrefs.getState().toggleFilter(k)}
                >
                  {k === "favourites" && <IconHeart filled={on} size="1em" />}
                  {t(FILTER_LABEL[k])}
                  <span className="chip__n">{counts[k]}</span>
                </button>
              );
            })}
            {view.filters.length > 0 && (
              <button type="button" className="chip chip--clear" onClick={() => useLibraryPrefs.getState().setView({ filters: [] })}>
                <IconClose size="1em" />
                {t("library.clearFilters")}
              </button>
            )}
          </div>
          <div className="chips chips--lists" role="radiogroup" aria-label={t("library.playlists")}>
            <span className="chips__label">
              <IconPlaylist size="1.1em" />
            </span>
            <button type="button" role="radio" aria-checked={!playlist} className={cx("chip", !playlist && "is-on")} onClick={() => selectPlaylist(undefined)}>
              {t("library.allSongs")}
              <span className="chip__n">{songs.length}</span>
            </button>
            {playlists.map((p) => (
              <button
                key={p.id}
                type="button"
                role="radio"
                aria-checked={playlist?.id === p.id}
                className={cx("chip chip--list", playlist?.id === p.id && "is-on")}
                onClick={() => selectPlaylist(p.id)}
              >
                {p.name}
                <span className="chip__n">{p.songIds.length}</span>
              </button>
            ))}
            <button type="button" className="chip chip--add" onClick={() => setDialog("new")}>
              <IconPlus size="1em" />
              {t("library.newPlaylist")}
            </button>
          </div>
        </div>
      )}

      {playlist && (
        <div className="playlist-head" data-testid="playlist-head">
          <div className="playlist-head__info">
            <h2 className="playlist-head__name">{playlist.name}</h2>
            <span className="muted">{t("common.songs", { count: playlist.songIds.length })}</span>
          </div>
          <Button variant="gold" icon={<IconParty />} disabled={!shown.length} onClick={queuePlaylist}>
            {t("library.queuePlaylist")}
          </Button>
          <Button variant="ghost" icon={<IconEdit />} onClick={() => setDialog("rename")}>
            {t("library.rename")}
          </Button>
          <Button variant="ghost" icon={<IconTrash />} onClick={() => setDialog("delete")}>
            {t("library.delete")}
          </Button>
        </div>
      )}

      {error && (
        <div className="library__error">
          {t("lib.readError", { error })}{" "}
          <Button size="sm" onClick={() => void refresh()}>
            {t("common.retry")}
          </Button>
        </div>
      )}

      {!loading && songs.length === 0 && !error && (
        <div className="empty">
          <h2>{t("lib.emptyTitle")}</h2>
          <p>{t("lib.emptyBody")}</p>
          <div className="row">
            <Button variant="primary" size="lg" icon={<IconLink />} onClick={() => go({ name: "import", tab: "suno" })} autoFocusNav>
              {t("lib.importSuno")}
            </Button>
            <Button size="lg" icon={<IconImport />} onClick={() => go({ name: "import", tab: "files" })}>
              {t("nav.import")}
            </Button>
          </div>
        </div>
      )}

      {prefsLoaded && showRows && (contItems.length > 0 || tonightItems.length > 0) && (
        <div className="song-rows">
          <SongRow id="row-continue" title={t("library.continueRow")} items={contItems} onOpen={setOpen} onFocusSong={onFocusSong} />
          <SongRow id="row-tonight" title={t("library.tonightRow")} items={tonightItems} onOpen={setOpen} onFocusSong={onFocusSong} />
        </div>
      )}

      {songs.length > 0 && shown.length === 0 && (
        <div className="empty">
          {playlist && !q && !view.filters.length ? t("library.playlistEmpty") : q ? t("lib.noMatch", { q }) : t("library.noFilterMatch")}
        </div>
      )}
      {songs.length > 0 && shown.length > 0 && shown.length !== songs.length && (
        <div className="library__count muted" aria-live="polite">
          {t("library.countOf", { shown: shown.length, total: songs.length })}
        </div>
      )}

      {loading && songs.length === 0 ? (
        <div className="song-grid" role="list" aria-label={t("lib.songs")}>
          {Array.from({ length: 8 }, (_, i) => (
            <div key={i} className="song-skel" />
          ))}
        </div>
      ) : (
        <VirtualGrid songs={shown} label={t("lib.songs")} homeId={homeId} onOpen={setOpen} onFocusSong={onFocusSong} onHoverSong={onHoverSong} onCardKey={onCardKey} />
      )}

      <div className="keyhints">
        <span>
          <Kbd>{t("keys.arrows")}</Kbd> {t("lib.hintBrowse")}
        </span>
        <span>
          <Kbd>Enter</Kbd> {t("lib.hintSing")}
        </span>
        <span>
          <Kbd>{"F"}</Kbd> {t("library.hintFav")}
        </span>
        {playlist ? (
          <span>
            <Kbd>{"Shift + ←/→"}</Kbd> {t("library.hintMove")}
          </span>
        ) : (
          <span>
            <Kbd>{"Home/End"}</Kbd> {t("library.hintJump")}
          </span>
        )}
        <span>
          <Kbd>Esc</Kbd> {t("lib.hintBack")}
        </span>
        <span>
          <Kbd>F11</Kbd> {t("lib.hintFullscreen")}
        </span>
      </div>

      <SongSheet entry={open} onClose={() => setOpen(null)} />
      <PlaylistNameDialog
        open={dialog === "new" || dialog === "rename"}
        title={dialog === "rename" ? t("library.renamePlaylist") : t("library.newPlaylist")}
        initial={dialog === "rename" && playlist ? playlist.name : t("library.playlistDefaultName")}
        submitLabel={dialog === "rename" ? t("common.save") : t("library.create")}
        onSubmit={(name) => {
          const st = useLibraryPrefs.getState();
          if (dialog === "rename" && playlist) st.renamePlaylist(playlist.id, name);
          else selectPlaylist(st.createPlaylist(name).id);
        }}
        onClose={() => setDialog(null)}
      />
      <DeletePlaylistDialog
        open={dialog === "delete" && !!playlist}
        name={playlist?.name ?? ""}
        onConfirm={() => {
          if (!playlist) return;
          useLibraryPrefs.getState().deletePlaylist(playlist.id);
          toast(t("library.deleted", { name: playlist.name }), "ok");
        }}
        onClose={() => setDialog(null)}
      />
    </div>
  );
}

function Spotlight({ entry, playing, count, ready, fav }: { entry: SongEntry; playing: boolean; count: number; ready: number; fav: boolean }) {
  const real = useCoverUrl(entry);
  const h0 = entry.song.header;
  const [gen, setGen] = useState<string | undefined>();
  useEffect(() => {
    if (real || entry.coverUrl || h0.cover) return setGen(undefined);
    setGen(cachedGenerated(h0.title, h0.artist));
    let alive = true;
    void getGenerated(h0.title, h0.artist).then((u) => alive && setGen(u));
    return () => {
      alive = false;
    };
  }, [real, entry.coverUrl, h0.cover, h0.title, h0.artist]);
  const url = real ?? gen;
  const t = useT();
  const h = entry.song.header;
  const lines = entry.song.tracks[0]?.lines.length ?? 0;
  const lang = normLanguage(h.language);
  const dur = useSongDuration(entry);
  const lyric = (entry.song.tracks[0]?.lines ?? [])
    .slice(0, 3)
    .map((l) => l.notes.map((n) => n.text.replace(/~/g, "")).join("").trim())
    .filter(Boolean);
  return (
    <section className="spotlight" aria-live="polite">
      <div className="spotlight__bg" style={url ? { backgroundImage: `url("${url}")` } : undefined} key={entry.id} />
      <div className="spotlight__art" key={"a" + entry.id}>
        <Cover entry={entry} full />
      </div>
      <div className="spotlight__info" key={"i" + entry.id}>
        <div className="eyebrow">{t("lib.eyebrow", { songs: t("common.songs", { count }), ready })}</div>
        <h1 className="spotlight__title">{h.title}</h1>
        <div className="spotlight__artist">{h.artist}</div>
        <div className="row spotlight__tags">
          <StatusBadge entry={entry} />
          {isDuet(entry) && <Badge tone="p2">{t("common.duet")}</Badge>}
          {fav && (
            <Badge tone="p1">
              <IconHeart filled size="0.9em" /> {t("library.filterFavourites")}
            </Badge>
          )}
          {h.language && <Badge>{lang ? t(lang === "pl" ? "library.langPl" : "library.langEn") : h.language}</Badge>}
          <span className="muted">
            {fmtDuration(dur)} · {t("common.lines", { count: lines })}
            {entry.meta?.styleTags ? ` · ${entry.meta.styleTags}` : ""}
          </span>
        </div>
        <div className="spotlight__hint">
          {playing ? (
            <span className="spotlight__live">
              <IconPlay /> {t("lib.previewing")}
            </span>
          ) : (
            <span className="muted">
              {t("lib.pressPre")}
              <Kbd>Enter</Kbd>
              {t("lib.pressPost")}
            </span>
          )}
        </div>
      </div>
      {lyric.length > 0 && (
        <div className="spotlight__lyrics" key={"l" + entry.id} aria-hidden="true">
          {lyric.map((ln, i) => (
            <p key={i} style={{ opacity: 1 - i * 0.28 }}>
              {ln}
            </p>
          ))}
        </div>
      )}
    </section>
  );
}
