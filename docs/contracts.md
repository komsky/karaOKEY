# KaraOKEY build contracts (M0)

Read docs/project-plan.html for the product. This file is the source of truth for how the pieces talk.
**Owners edit only their own folders.** Types files under `src/*/types.ts` are frozen contracts: if one
must change, change it minimally, keep it backward-compatible, and say so in your final report.

## Target
- Windows 11 desktop, Intel Arc GPU (Intel NUC), one USB studio mic, shown on a TV over HDMI (fullscreen, 1080p or 4K).
- Must also run on other hardware later: CPU fallback always works.
- Personal use, open-source with attribution (MIT for our code; MMS CC-BY-NC model OK).
- English mostly, some Polish.

## Repo layout and owners
| Path | Owner stream |
|---|---|
| `src/chart/`, `src/platform/`, `src/library/`, `fixtures/` | W1 chart + platform + library data |
| `src/audio/` | W3 audio engine |
| `src/score/` | W4 scoring |
| `src/stage/` | W5 sing screen + results renderer |
| `src/editor/` | W6 editor |
| `src/ui/`, `src/party/`, `src/state/`, `src/App.tsx`, `src/main.tsx`, `src/styles.css` | W7 app shell, design system, library screen, party, settings |
| `src-tauri/`, `.github/workflows/`, `scripts/` | W8 desktop shell + CI + installer |
| `analyzer/` | W2 Python analyzer |

Root `package.json`, `tsconfig.json`, `vite.config.ts`: coordinator only. If you need an npm dependency,
run `pnpm add <pkg>` once (retry if the lockfile is busy) and mention it in your report.

## Contracts
1. Chart model: `src/chart/types.ts` (+ `src/chart/index.ts` exports `parseUltraStar(text): Song`, `writeUltraStar(song): string`, helpers).
2. Analyzer: JSON-RPC over stdio (below) + `analysis.json` = `Analysis` in `src/chart/types.ts`.
3. Audio + pitch stream: `src/audio/types.ts` (+ `src/audio/index.ts` exports `getAudioEngine(): AudioEngine`).
4. Scoring: `src/score/types.ts` (+ `src/score/index.ts` exports `createScorer`, `ratingTitle(total)`).
5. Platform: `src/platform/types.ts` (+ `src/platform/index.ts` exports `platform: Platform`, auto-picks tauri vs web).
6. Screens (React components, W5/W6 export, W7 mounts them):
   - `src/stage/index.ts`: `SingScreen` props `{ entry: SongEntry; players: PlayerSetup[]; onFinish(results: ScoreState[]): void; onQuit(): void }`, `ResultsScreen` props `{ entry; players; results; onContinue() }`.
   - `PlayerSetup = { name: string; color: string; difficulty: Difficulty; micDeviceId?: string; channel?: number; trackIndex: number }` defined in `src/stage/types.ts` (W5).
   - `src/editor/index.ts`: `EditorScreen` props `{ entry: SongEntry; onClose(saved?: SongEntry): void }`.

## Song folder on disk (library root = `%USERPROFILE%\Music\KaraOKEY` by default, setting `libraryDir`)
```
<Artist> - <Title>/
  song.txt          UltraStar 1.2.0 (#VERSION:1.2.0, #AUDIO, #VOCALS, #INSTRUMENTAL, #COVER, #BPM, #GAP)
  audio.mp3         original
  instrumental.wav  backing (or .mp3/.ogg)
  vocals.wav        lead vocal (guide + reference)
  cover.jpg
  analysis.json     Analysis (see types)
  meta.json         SongMeta
```
Songs without analysis.json (community UltraStar charts) must work everywhere.

## Analyzer protocol (W2 implements, W8 spawns, W1 platform/tauri.ts calls through Tauri commands)
Process: `uv run --project <analyzerDir> karaokey-analyzer serve` (stdin/stdout NDJSON, UTF-8, logs to stderr).
- Request: `{"id": 1, "method": "import", "params": {...}}`
- Response: `{"id": 1, "result": {...}}` or `{"id": 1, "error": {"message": "..."}}`
- Event: `{"event": "progress", "jobId": "...", "stage": "separate", "progress": 0.42, "message": "..."}` (stages = ImportProgress.stage)

Methods:
- `ping` -> `{"version": "0.1.0", "device": "dml|cuda|cpu", "torchDevice": "cpu|cuda|xpu", "python": "3.11.x",
  "features": {separation, ctc, transcribe, f0}}`
- `import` params: `{jobId, libraryDir, sunoUrl?, audioPath?, vocalsPath?, lyrics?, title?, artist?, language?, sunoToken?,
  quality?, separation?: "vocals"|"karaoke"|"fast", asrModel?: "qwen3-asr-1.7b"|"qwen3-asr-0.6b", transcribe?: false}`
  -> `{songDir, songId, status, lyricsSource: "provided"|"suno"|"transcribed", language, ...}`.
  Steps: download from Suno if `sunoUrl` (clip JSON: title, lyrics, audio_url, image_url; aligned lyrics with `sunoToken` if given)
  -> separate (skip if vocalsPath; `separation` picks the profile) -> transcribe (stage `transcribe`, only when there are
  no lyrics and no Suno words: Qwen3-ASR on the vocal stem, written to `lyrics.txt`, status `needs-review`)
  -> align (Suno aligned words if available, else forced alignment of the lyrics on vocals)
  -> syllables -> f0 -> notes -> write song.txt + analysis.json + meta.json + cover.
- `repitch` params `{songDir, lines?: number[]}` -> `{ok: true}` (rewrites note pitches in song.txt from analysis f0 for those lines, keeps timing).
- `models` -> `{models: [{name, task, installed, available, optional, sizeMb, sizeBytes, partialBytes?, error?, errorCode?, errorUrl?}], dir}`
  (`task` pitch|separation|align|asr; `optional` models are left out of a `download_models` call without `names`);
  `download_models` params `{jobId, names?}` streams progress events with `bytes/total/modelBytes/modelTotal/speed/eta`. Downloads are
  resumable (HTTP Range into `<file>.part`) and size/SHA-256 verified; network failures carry `code: "network"` and name the URL.
- `self_test` params `{jobId?, steps?}` -> `{ok, steps: [{name, label, ok, ms, detail}]}`: bundled MP3/M4A decode, SwiftF0, synthetic
  end-to-end import (offline).
- `suno_resolve` params `{urls, sunoToken?, maxPages?, maxClips?}` -> one entry per Suno playlist (`suno.com/playlist/<uuid>`)
  or profile (`suno.com/@handle`) link: `{url, kind, id, title, artist, coverUrl, clips: [suno_info entries], total?, truncated?}`,
  or `{url, clips: [], error, code}`. Pages through Suno's public playlist / profile JSON (caps: 40 pages, 500 songs).
  Platform: `sunoResolve?(urls)`; `cancelImport?(jobId)` calls `cancel`.
- `cancel` params `{jobId}` -> `{ok}` (import, download_models, self_test).

## Look
Dark stage #0E0B1F, magenta #FF3D8B (P1), cyan #3DE0FF (P2), gold #FFC53D (golden notes), ok green #7CF0A9.
Fonts Space Grotesk (display) + Inter (UI). Everything sized in `rem`/`vmin` so it scales from laptop to 4K TV; 10-foot UI: big type, readable from the sofa.
Keyboard + mouse; gamepad optional later.
