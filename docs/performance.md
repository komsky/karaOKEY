# Performance and memory

The target is an Intel NUC with Intel Arc graphics running Windows 11, WebView2 and a 4K TV. These
numbers come from headless Chromium on a Linux CI box, so treat them as relative: compare a before
run with an after run, not with the real machine.

How to measure: `e2e/perf.spec.ts`. It runs in the normal `pnpm e2e` suite and writes
`e2e/artifacts/perf.json`. Set `PERF_OUT=<file>` to write somewhere else. `PERF_RUNS` (default 5)
sets how many startup runs to take, and `PERF_SONGS` (default 10) sets the length of the party night.
To compare two builds, run `vite build --outDir <dir>` for each one. Serve each with
`vite preview --outDir <dir> --port <p> --bypass-lock` and run the spec once per port, using
`E2E_PORT=<p>`.

"Before" is `v0.1.8` (HEAD `7c5443b`). "After" is this pass. Both builds have the same
`kk:app-eval` and `kk:library-interactive` performance marks.

## Results

| Metric | Before | After | Change |
| --- | ---: | ---: | ---: |
| JS loaded before the library is interactive | 830 KB in 1 file | 541 KB in 10 files | −35 % |
| CSS loaded before the library is interactive | 129 KB | 80 KB | −38 % |
| Time to library interactive, cold (median of 5) | 208 ms | 166 ms | −20 % |
| Time to library interactive, warm (reload) | 215 ms | 140 ms | −35 % |
| Same, cold, CPU throttled ×4 | 590 ms | 503 ms | −15 % |
| Same, warm, CPU throttled ×4 | 387 ms | 321 ms | −17 % |
| Sing loop at 4K: stage script time per frame (draw + DOM) | 0.83 ms | 0.69 ms | −17 % |
| Sing loop at 4K: worst stage frame | 3.6 ms | 1.7 ms | −53 % |
| Sing loop at 4K: JS allocated per second | 1509 KB/s | 623 KB/s | −59 % |
| React commits per second while singing (quick sing) | 0 | 0 | — |
| `SingScreen` renders per second under a party overlay (`onProgress`) | 4.5 | 0.5 | −89 % |
| JS heap at the library after 10 songs (after GC) | 12.3 MB | 8.0 MB | −35 % |
| JS heap growth from song 1 to song 10 (budget: < 30 MB) | 1.2 MB | 1.2 MB | — |
| Web Audio nodes still alive at the library | 32 | 19 | −13 |
| Mic tracks, object URLs and AudioBuffers still alive at the library | 0 | 0 | — |
| `requestAnimationFrame` callbacks per second when idle at the library | 1 | 1 | — |

"Time to library interactive" runs from the start of navigation to the first frame that shows every
fixture card. Headless Chromium renders 4K in software at about 15 fps, so the 4K figures are script
time only. Raster and GPU time on Intel Arc are not measured here.

## What changed

### Bundle and startup

- **Code splitting** (`src/ui/lazy.ts`, `App.tsx`, `ui/deps.ts`): the library is the only screen
  in the startup bundle. Each of these screens is now a `React.lazy` chunk: the stage (sing and
  results), editor, party screens, setup wizard, import, settings and mic check.
  - Before this change, `ui/deps.ts` re-exported the stage and the editor statically, and almost
    every module imports `platform` from it. That pulled both into the startup bundle.
    `SingScreen`, `ResultsScreen` and `EditorScreen` are now lazy wrappers. `PartySingScreen` still
    imports `SingScreen` from `ui/deps` unchanged.
  - When the app is idle, `prefetchScreens()` loads the likely next chunks one at a time, starting
    1.2 s after mount: the stage, settings, import and the party screens. Opening them stays
    instant. The editor, wizard and mic check load on demand. Opening the song sheet also preloads
    the stage and the editor.
  - Once a chunk has loaded, `lazyScreen` gives React a thenable that has already resolved. The
    screen then mounts in the same commit as the route change, with no fallback frame. This also
    means a key pressed right after the route changes is not lost while the chunk is still mounting.
- **Loading state** (`src/ui/ScreenLoading.tsx`): the Suspense fallback stays invisible for 200 ms
  so fast loads never flash. After that it shows a soft spinner. When the screen arrives, it gives
  focus back to the screen if nothing has it, so the remote and gamepad keep working.
- **Vendor chunk**: React (react, react-dom, scheduler) is its own long-lived `vendor-react` chunk.
- **Font preload** (`vite.config.ts`): the build adds `<link rel="preload">` tags for the Latin
  subsets of Inter 400/500/600/800 and Space Grotesk 500/700. Space Grotesk's latin-ext subset is
  preloaded too, because Polish titles use it. Before, the fonts were found only after the CSS and
  JS had run, about 190 ms into the load with the CPU throttled ×4. Now they load in parallel with
  the JS from about 25 ms.
- **Library load starts earlier**: `App.tsx` calls `refresh()` when the module is evaluated, so the
  song list loads while React renders for the first time. Before, it waited for the mount effect.

### Memory over a party night

The spec sings 10 songs in a row. It uses the real mic path, with Chromium's fake capture device
feeding the AudioWorklet taps and the recorder. Every third song switches to practice at 75 % speed,
which runs the time-stretch worker. Every second song opens and closes the instant replay. After
each song the spec forces GC and records the heap, DOM nodes, listeners, live Web Audio nodes and
buffers (tracked with a `FinalizationRegistry`), running mic tracks, object URLs that were never
revoked, intervals, workers and idle rAF callbacks.

- **Recordings outlived the results screen.** The last performance (pitch frames plus the raw voice
  takes) stayed in memory until the next song started, even though only the results screen can
  replay it. `releasePerformance()` now frees it when the results screen unmounts. That accounts
  for the 7–12 MB sawtooth in the before rows. With a real mic on a 4-minute song, the voice is
  another ~23 MB of Int16 samples per singer, and that memory is outside the JS heap.
- **Dev hooks kept the finished stage alive.** `window.__kstEngine` and `__kstReplay` (demo,
  `?micAlign` and replay) held the disposed engine, with its player, nodes and frames. Dispose now
  removes them. This accounts for the 32 → 19 live audio nodes.
- No leaks were found in mic streams (all tracks stop), AudioNodes (the live count stays flat),
  listeners (369 after every song), DOM nodes, object URLs, intervals, rAF loops or workers (each
  one terminates).

### Stretch cache

`src/audio/stretchCache.ts` keeps one LRU (least recently used) cache for every player, capped at
**256 MB** of float samples. A buffer set that is in use (the player's current rate) is never
evicted, even if it alone is over the budget. Each player still keeps at most two rates. Disposing a
player, or loading a new song, drops its entries, so a song's buffers are freed when you leave it.
Unit tests: `src/audio/stretchCache.test.ts`.

### Render loop

The heap sampling profiler (`HeapProfiler.startSampling`, in the 4K render test) showed which code
allocated the most: colour strings (`rgba`, `mix`, `hexToRgb`), new gradients for every frame, and
dash and pass arrays.

- `gfx.ts`: colour helpers are memoised in bounded nested maps, so they allocate nothing once
  warm. Alpha is quantised to 1/1000, which looks the same because the canvas stores alpha in
  8 bits.
- `engine.ts`: each lane's panel, past-tint and playhead gradients, its note-bar sprites and its
  dash patterns are cached per layout and per theme (`Lane.gx`). Each player's trail colours and
  hit-fill sprites are also cached. Sprite-key strings are no longer built for every note in every
  frame. The background glow's opacity is written only when it changes.
- `themeBg.ts`: gradients that depend only on the theme and size are cached: sky, sun, sea, floor,
  night sky and the lyric band. Each star's colour now comes from the memoised `rgba`.
- The rest of the allocations are mostly V8 boxing doubles passed to Canvas API calls. Removing that
  would need a different drawing approach.
- **React**: a quick sing commits nothing while singing, because the stage draws outside React.
  `SingScreen` is now `memo`, so a party overlay re-rendering 5 times a second on `onProgress` no
  longer re-renders the stage's React tree. To count this, open the stage harness with
  `?demo&progress`: it records `window.__singRenders` and `__overlayRenders` with a React Profiler.

## Not done (outside this pass's files)

- Done in the next section: on Tauri, `platform.listSongs()` now uses one `scan_library` call. The
  web build (`web.ts`) still loads its songs one after another, but it only holds the fixtures and
  dropped folders.
- Done in the next section: only the active language catalog loads at startup.
- `state/settings` imports the audio engine, so the engine (about 40 KB with pitch and recorder)
  stays in the startup bundle.

## Desktop library load and lazy language catalogs

This pass closes the first two "Not done" items above. Numbers come from a 4-core Linux CI container
(release Rust build, Node 22 for the parse figures). A Linux run of the real Tauri app was not part of
this pass, so the IPC cost is described, not measured.

### `scan_library`: one IPC call for the whole library

Before, `tauriPlatform.listSongs()` called `list_song_dirs`, then for each song, one after another:
`read_text(song.txt)`, `read_text(analysis.json)` and `read_text(meta.json)` (plus `readDir` for a
community chart name). With 500 songs, that is about 1,500 to 2,000 IPC round trips in series. Each
one is a WebView2 message and a JSON reply, so this is the cost that grows with the library.

Now `scan_library` (`src-tauri/src/library_index.rs`, documented in `src-tauri/COMMANDS.md`) returns
every song folder with its raw chart, analysis and meta texts in one call. It walks the same folders as
`list_song_dirs`, level by level, on up to 8 threads (std scoped threads, no new crates). A persistent
index (`<app cache>/library-index-<hash>.bin`, a length-prefixed binary file, so loading it is about
one file read) remembers each folder's files by name, size and mtime. Folders that did not change are
not read again. The index stays in memory between calls, so a refresh after an import or a drop only
walks and stats the folders. It is written on a background thread after the reply. The old commands
(`list_song_dirs`, `read_text` and the rest) are unchanged, and `tauri.ts` falls back to them if
`scan_library` fails.

Benchmark: `cargo test --release bench_500 -- --nocapture` in `src-tauri`. It makes 500 synthetic
song folders in a temp dir: a ~6 KB chart, a 280-word `analysis.json`, `meta.json`, a cover and 3
audio stubs each, a third of them under artist folders. That is 12 MB of text in total. Set
`KARAOKEY_BENCH_COLD_DISK=1` (Linux, as root) to drop the OS page cache before each phase, which is
like the first start after a reboot. The "old" column is the same walk and file reads done in series
in Rust, so it leaves out the ~1,500 IPC round trips the old JS path also paid.

| 500 songs | Page cache warm | Page cache dropped |
| --- | ---: | ---: |
| Old: walk, then 3 reads per song in series (no IPC) | 14 ms | 118 ms |
| `scan_library`, first run (no index) | 15 ms | 57 ms |
| `scan_library`, next start (index file, nothing changed) | 20 ms (11 ms of it is loading the index) | 41 ms |
| `scan_library`, refresh in the same session, 1 song changed | 8 ms | 8 ms |
| Index write (background, not on the critical path) | 10 ms | 10 ms |
| Reply size / serialise | 13.8 MB / 19 ms | same |

With a warm page cache, Linux reads small files so fast that the index barely helps. It pays off when
opening files is slow: after a reboot (−65 % vs the old reads), and on Windows, where NTFS and
Defender's real-time scan add a cost to every file open.

### Parsing: sliced on the main thread, first screenful first

`src/library/parse-bench.test.ts` (runs in `pnpm vitest run`) parses 500 scanned songs of the same
shape. Medians:

| 500 songs | Time |
| --- | ---: |
| `JSON.parse` of the IPC reply (14.5 MB) | 16 ms |
| Parse charts, `analysis.json` and `meta.json` (`buildEntry`) | 123 ms |
| Parse charts only | 78 ms |
| Parse the first 60 | 12 ms |
| Receive 500 parsed songs from a Web Worker (structured-clone deserialize only) | 118 ms |
| Sliced parse: first 60 songs shown | 16 ms |
| Sliced parse: all 500 parsed | 135 ms |
| Sliced parse: longest main-thread task | 16 ms |

Parsing 500 songs takes ~120 ms, which is over the 50 ms budget for one task. A Web Worker does not
help, though. Handing the parsed songs back to the main thread costs about as much as parsing them,
because structured clone rebuilds every note object. So `parseScannedSliced()` (`src/platform/scan.ts`)
parses on the main thread in slices instead:

- It first orders the folders as the library shows them (artist, then title, read from the header
  tags only).
- It parses the first 60 at once and hands them to the library store, so the first screen of cards
  renders after ~16 ms of parsing.
- It parses the rest in slices of at most 8 ms, with `scheduler.yield()` (or a `MessageChannel` task)
  between slices, and pushes the growing list at most every 100 ms.

`useLibrary.refresh()` uses this progressive path only for the first load. A later refresh keeps the
old list until the new one is complete, so nothing flickers. On the desktop,
`window.__karaokeyPerf.firstSongsMs` records when the first screenful arrived, and `scanPerf` in
`src/platform/tauri.ts` keeps the IPC and parse split.

### Lazy language catalogs

`src/i18n/index.ts` now bundles only English. English is the source of truth for keys and the
fallback, so `MsgKey` typing is unchanged. Polish is a separate chunk loaded with `import("./pl")`.
The module awaits the active language's catalog at top level, so the UI's first render, and every
`t()` call, is still synchronous and already in the right language. Switching to a language that has
not loaded yet loads it, then re-renders. Both catalogs are prefetched when the app is idle (4 s after
start), so switching is instant and `isDefaultPlayerName()` still knows "Gracz 2".

| Production build (`vite build`) | Before | After |
| --- | ---: | ---: |
| JS in `index.html` (entry + modulepreload) | 557 KB (183 KB gzip) in 10 files | 505 KB (170 KB gzip) in 19 files |
| Polish catalog | in the startup `i18n` chunk | `pl-*.js`, 57 KB, loaded only for Polish |

The top-level await makes Rolldown split the old entry chunk into more, smaller preloaded files. They
all load in parallel from `modulepreload`.
