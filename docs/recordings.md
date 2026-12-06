# Performance recording and instant replay

## What is recorded
- During every song (solo, duet, party), each singer's mic is recorded **raw** (pre-gain, pre-filter, the chosen
  channel, mono) by an extra AudioWorklet tap (`MicInput.record`, `src/audio/engine.ts`) into 16-bit memory blocks
  on the **song timeline** (`TakeBuffer`, `src/audio/recorder.ts`). Each chunk is placed with the same latency
  compensation as pitch frames (`ctxToSongTime`: heard song time + output latency − chunk age − calibrated mic
  delay), so the voice lines up with the backing on replay. Memory: ~29 MB per singer for a 5-minute song,
  hard cap 15 minutes.
- Every pitch frame the stage receives is kept too (for the replay highway).
- Demo singers (`?demo`) have no audio: replays hum their recorded pitch frames (`synthTake`).
- Practice runs (looping / slow-down) are not recorded.

## Replay (results screen)
- **Replay best moment** (key `R`): a ~15 s window centred on the best-scoring line of any singer.
- **Play full performance**: first sung frame to the last line.
- The stage runs in replay mode (`StageEngine` with `opts.replay`): no mics, the recorded frames are fed in by
  song time (`feedReplay`), the backing plays with the recorded voices as `Player.setOverlay` sources on the same
  clock, guide vocal muted, scores hidden. Esc closes, Enter / R watches again.

## Privacy and saving
- In-memory recording is **always on** (replays, party mode) and only the **last** performance is kept; it is
  dropped when the next song starts or the app closes. Nothing is written anywhere unless the user turns on
  **Settings › Recordings › Record performances** (setting `recordPerformances`, default **off**).
- With it on, the results screen saves, per real (non-demo) recording:
  - desktop: `<songDir>/recordings/<YYYY-MM-DD_HHMMSS>-<singer>.webm` (voice only, padded so it starts at song
    time 0) and `<YYYY-MM-DD_HHMMSS>-<singers>-mix.webm` (offline mix with the backing via `OfflineAudioContext`,
    voices normalised, duets panned apart), written with the `write_bytes` command;
  - web: the same two files in IndexedDB (`karaokey-recordings`), with a download link where `<a download>` works.
- Encoding: Opus in WebM through WebCodecs (`src/audio/webm.ts`, minimal EBML muxer); WAV fallback when WebCodecs
  Opus is missing (the extension then is `.wav`).
- Settings › Recordings lists saved files with play / delete / open folder (desktop) / download (web).

## Tests
- `src/audio/recorder.test.ts`: alignment formula, jitter snapping / seeks / caps of `TakeBuffer`, overlay start
  maths, mix levels, best-moment window, WAV + WebM structure. `src/platform/recordings-common.test.ts`: file names.
- `e2e/replay.spec.ts`: real mic path with Chromium's fake capture device playing a melody synthesised from the
  short fixture chart; asserts the replay animates, schedules the recorded voice and saves decodable files.
