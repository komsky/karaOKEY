# src/library (W1)

`useLibrary` is a small zustand store over `platform.listSongs()`: `songs`, `loading`, `error`, `query`, `refresh()`
(dedupes concurrent calls), `setQuery(q)`, `get(id)`, `upsert(entry)` (after save/import), `reload(id)` (re-read one
song), and `filtered()`; `useFilteredSongs()` is the memoized React hook for the search result, and `filterSongs(songs, q)`
is the pure function behind it (case/diacritic-insensitive match on title, artist, language, genre, year, folder and lyrics,
all terms must match). Call `useLibrary.getState().refresh()` once at app start and after `platform.addFolder()`,
drag-drop (`listenForSongDrops`) or an import finishes.

- `organize.ts`: pure favourites / playlists / play-history / filter-chip / sort logic (tested in `organize.test.ts`);
  the persisted store is `src/state/libraryPrefs.ts` (`library.favourites|playlists|history|view` settings).
- `covers.ts`: ~320 px cover thumbnails (web: IndexedDB `karaokey-thumbs`; desktop: `<songDir>/.karaokey/cover-320-*.jpg`
  via `write_bytes`) and deterministic canvas-generated covers for songs without art; work is time-sliced per frame.
- `stress.ts`: `?stress=N` (web) adds N virtual songs built from the fixtures; timings on `window.__karaokeyPerf`.
