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

- `platform.listSongs()` loads songs one after another, in both `web.ts` and `tauri.ts`. On
  Tauri, each song is a separate round of IPC reads. With 500 songs, running a few at a time in
  parallel would cut library load the most. This is the biggest remaining startup item.
- The two locale catalogs (en and pl, about 100 KB) are always in the startup bundle. Loading only
  the active language would need an async step in `src/i18n`.
- `state/settings` imports the audio engine, so the engine (about 40 KB with pitch and recorder)
  stays in the startup bundle.
