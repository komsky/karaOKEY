/**
 * Library organisation store: favourites, playlists, play history and the library view (sort + filter
 * chips + selected playlist). Persisted through platform settings as small JSON values:
 * `library.favourites`, `library.playlists`, `library.history`, `library.view`.
 * Plays are recorded when the sing screen opens (practice included: it is still "singing it").
 */
import { create } from "zustand";
import { useMemo } from "react";
import { platform } from "../platform";
import { useRouter } from "./router";
import { useScores } from "./scores";
import {
  FILTER_KEYS,
  SORT_KEYS,
  addToPlaylist,
  createPlaylist,
  deletePlaylist,
  moveInPlaylist,
  newPlaylistId,
  recordPlay,
  removeFromPlaylist,
  renamePlaylist,
  sanitizeHistory,
  sanitizeIds,
  sanitizePlaylists,
  toggleId,
  type FilterKey,
  type PlayHistory,
  type Playlist,
  type SongFacts,
  type SortKey,
} from "../library/organize";

export interface LibraryView {
  sort: SortKey;
  filters: FilterKey[];
  /** selected playlist id, or undefined for all songs */
  playlistId?: string;
}

const DEFAULT_VIEW: LibraryView = { sort: "recent", filters: [] };

interface LibraryPrefsState {
  loaded: boolean;
  favourites: string[];
  playlists: Playlist[];
  history: PlayHistory;
  view: LibraryView;
  load(): Promise<void>;
  toggleFavourite(songId: string): boolean;
  setView(patch: Partial<LibraryView>): void;
  toggleFilter(f: FilterKey): void;
  createPlaylist(name: string, firstSongId?: string): Playlist;
  renamePlaylist(id: string, name: string): void;
  deletePlaylist(id: string): void;
  addToPlaylist(id: string, songId: string): void;
  removeFromPlaylist(id: string, songId: string): void;
  moveInPlaylist(id: string, songId: string, delta: number): void;
  recordPlay(songId: string, at?: number): void;
}

const KEY = {
  favourites: "library.favourites",
  playlists: "library.playlists",
  history: "library.history",
  view: "library.view",
} as const;

function save(key: string, value: unknown) {
  void platform.setSetting(key, value).catch(() => undefined);
}

function sanitizeView(v: unknown): LibraryView {
  const o = (v && typeof v === "object" ? v : {}) as Partial<LibraryView>;
  return {
    sort: SORT_KEYS.includes(o.sort as SortKey) ? (o.sort as SortKey) : "recent",
    filters: Array.isArray(o.filters) ? o.filters.filter((f): f is FilterKey => FILTER_KEYS.includes(f as FilterKey)) : [],
    playlistId: typeof o.playlistId === "string" ? o.playlistId : undefined,
  };
}

let loading: Promise<void> | null = null;

export const useLibraryPrefs = create<LibraryPrefsState>((set, get) => {
  const setPlaylists = (playlists: Playlist[]) => {
    set({ playlists });
    save(KEY.playlists, playlists);
  };
  return {
    loaded: false,
    favourites: [],
    playlists: [],
    history: {},
    view: DEFAULT_VIEW,
    load() {
      if (get().loaded) return Promise.resolve();
      if (!loading) {
        const read = (k: string) => platform.getSetting<unknown>(k, null).catch(() => null);
        loading = Promise.all([read(KEY.favourites), read(KEY.playlists), read(KEY.history), read(KEY.view)]).then(([fav, pls, hist, view]) => {
          const v = sanitizeView(view);
          const playlists = sanitizePlaylists(pls);
          if (v.playlistId && !playlists.some((p) => p.id === v.playlistId)) v.playlistId = undefined;
          // keep anything changed while loading
          set((s) => ({
            favourites: s.favourites.length ? s.favourites : sanitizeIds(fav),
            playlists: s.playlists.length ? s.playlists : playlists,
            history: { ...sanitizeHistory(hist), ...s.history },
            view: s.view === DEFAULT_VIEW ? v : s.view,
            loaded: true,
          }));
        });
      }
      return loading;
    },
    toggleFavourite(songId) {
      const favourites = toggleId(get().favourites, songId);
      set({ favourites });
      save(KEY.favourites, favourites);
      return favourites.includes(songId);
    },
    setView(patch) {
      const view = { ...get().view, ...patch };
      set({ view });
      save(KEY.view, view);
    },
    toggleFilter(f) {
      get().setView({ filters: toggleId(get().view.filters, f) as FilterKey[] });
    },
    createPlaylist(name, firstSongId) {
      const id = newPlaylistId();
      let list = createPlaylist(get().playlists, name, id);
      if (firstSongId) list = addToPlaylist(list, id, firstSongId);
      setPlaylists(list);
      return list.find((p) => p.id === id)!;
    },
    renamePlaylist(id, name) {
      setPlaylists(renamePlaylist(get().playlists, id, name));
    },
    deletePlaylist(id) {
      setPlaylists(deletePlaylist(get().playlists, id));
      if (get().view.playlistId === id) get().setView({ playlistId: undefined });
    },
    addToPlaylist(id, songId) {
      setPlaylists(addToPlaylist(get().playlists, id, songId));
    },
    removeFromPlaylist(id, songId) {
      setPlaylists(removeFromPlaylist(get().playlists, id, songId));
    },
    moveInPlaylist(id, songId, delta) {
      setPlaylists(moveInPlaylist(get().playlists, id, songId, delta));
    },
    recordPlay(songId, at = Date.now()) {
      const history = recordPlay(get().history, songId, at);
      set({ history });
      save(KEY.history, history);
    },
  };
});

/* record a play whenever the sing screen opens for a song */
if (typeof window !== "undefined") {
  let last: unknown = null;
  useRouter.subscribe((s) => {
    const r = s.route;
    if (r === last) return;
    last = r;
    if (r.name === "sing") {
      const id = r.entry.id;
      void useLibraryPrefs
        .getState()
        .load()
        .then(() => useLibraryPrefs.getState().recordPlay(id));
    }
  });
}

/** Everything sort/filter needs, memoized (reactive to favourites, history and high scores). */
export function useSongFacts(): SongFacts {
  const favourites = useLibraryPrefs((s) => s.favourites);
  const history = useLibraryPrefs((s) => s.history);
  const bySong = useScores((s) => s.bySong);
  return useMemo(() => {
    const best: Record<string, number | undefined> = {};
    for (const [id, list] of Object.entries(bySong)) best[id] = list[0]?.score;
    return { favourites: new Set(favourites), history, best };
  }, [favourites, history, bySong]);
}

export function useIsFavourite(songId: string): boolean {
  return useLibraryPrefs((s) => s.favourites.includes(songId));
}
