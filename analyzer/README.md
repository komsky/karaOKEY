# karaokey-analyzer

Python sidecar for KaraOKEY: turns a Suno link or an audio file + lyrics into an UltraStar song folder
(`song.txt`, `analysis.json`, `meta.json`, `cover.jpg`, stems). Protocol: see `docs/contracts.md`.

```
uv sync --extra full            # everything (torch CPU, audio-separator, transformers, rmvpe); `uv sync` = core only
uv run karaokey-analyzer serve  # NDJSON JSON-RPC on stdin/stdout, logs on stderr
uv run karaokey-analyzer import --audio song.mp3 --lyrics lyrics.txt --out "%USERPROFILE%\Music\KaraOKEY" [--vocals v.wav] [--suno-url URL --suno-token TOKEN]
uv run karaokey-analyzer import --suno-url URL --audio "Song title.mp3" --out ...   # Suno metadata + your downloaded MP3, no token
uv run karaokey-analyzer suno-info URL [URL...]                                   # title/artist/duration per link
uv run karaokey-analyzer import --audio song.mp3 --out ...                         # no lyrics: transcribed (Qwen3-ASR)
uv run karaokey-analyzer transcribe song.mp3 --separate [--language pl] [--model qwen3-asr-0.6b] [--out lyrics.txt]
uv run karaokey-analyzer separate song.mp3 --out stems/ [--profile vocals|karaoke|fast]   # timed, reports the device
uv run karaokey-analyzer ping | models | download-models | repitch <songDir> --lines 0 3
uv run karaokey-analyzer bench [--variant en-female-96] [--mode stem|mix|suno|suno-mix|ctc|ctc-mix] [--robust]   # benchmark
uv run --group dev pytest
```

Pipeline: Suno clip JSON / CDN download (+ unofficial aligned-lyrics endpoint when a token is given)
-> separation (audio-separator), profile `separation` / `KARAOKEY_SEPARATION`: `vocals` = Kim's Mel-Band RoFormer
(12.6 dB vocal SDR, best in audio-separator's list), `karaoke` = Gabox Mel-Band RoFormer karaoke (lead vocal only;
backing vocals stay in the instrumental), `fast` = UVR-MDX-NET Voc FT ONNX (DirectML on Arc); htdemucs fallback;
full mix if none. ONNX models get DirectML; torch models run on CUDA / Intel XPU when torch has it, else CPU (a GPU
failure retries on the CPU)
-> no lyrics given and none from Suno: `transcribe.py` writes them down. Qwen3-ASR (Apache-2.0, trained on singing and
whole songs; about half Whisper large-v3's WER on singing benchmarks; 30 languages incl. Polish) through transformers'
native `Qwen3ASRForConditionalGeneration`: phrases cut at pauses in the vocal stem become lines, the language is
probed on the longest phrases then forced, loops / fillers / hallucinations dropped, stanzas from long pauses and
repeated stanzas tagged `[Chorus]`; saved as `lyrics.txt`, cached, status `needs-review`. `KARAOKEY_ASR_MODEL`
(`qwen3-asr-1.7b` default, `qwen3-asr-0.6b` ~3x faster), `KARAOKEY_ASR_DTYPE`, `KARAOKEY_ASR_BATCH`
-> word timing: Suno aligned words (repaired + synced, below) > MMS CTC forced alignment (torch, CPU) > model-free
fallback: one global DP places every lyric syllable on an onset candidate (spectral flux on the vocal stem, pitch-step
novelty, voicing starts), with silence-inside-a-line, ad-lib/breath ("junk") loudness-weighted, held-line-end and
tempo costs (`align.align_onsets`)
-> `pipeline.refine_alignment` for every aligner's output (Suno, MMS CTC): collapsed / out-of-order words flagged,
global offset sync, (MMS CTC) cross-check against the model-free onset alignment: words > 0.5 s off it (1 s on a full
mix) stop anchoring, so do whole lines where most words are off and every word when most of the song is (CTC on singing
misplaces runs of words by seconds; `KARAOKEY_CTC_GUARD=0` skips this), anchored onset DP (snaps to onsets, re-places flagged words,
repairs lines, may leave a line unsung)
-> pyphen syllables (en_US / pl_PL) -> SwiftF0 f0 at 10 ms (RMVPE if its model is installed; numpy YIN last resort)
-> notes (median pitch per syllable, melisma splits, octave fix, key snap, golden notes), BPM 500 (30 ms beats), GAP = first note.

Lyrics tags: `[Verse 1 - Male]`, `[Female]`, `(Male:)`/`Kitten:` prefixes and named characters (`[Main Kitten solo]`)
assign singers; with 2+ singers the chart is an UltraStar duet (`P1`/`P2` blocks, `#P1`/`#P2` names; `[Both]`, `[Duet]`,
`[Chorus - all]` and untagged lines go to both). `spoken` / `rap` / `whisper` tags -> rap notes (R). Instrumental tags
(`[Intro - solo ukulele]`, `[Instrumental]`, `[Guitar Solo]`, `[Break]`) and `*stage directions*` give no notes. An empty
repeated `[Chorus]` / `[Chorus x2]` / `[Repeat Chorus]` copies the last chorus text; `line (x3)` and a lone `(x2)` repeat.
Written lines the singer skipped (the DP's line-skip option, or a line the aligner doubted word by word and squeezed)
get confidence 0.05 and become freestyle notes, with a warning, instead of pushing the following lines late.

Import `quality`: `"best"` (default: separation + forced aligner when installed) or `"fast"` (no separation: vocal-enhanced
full mix, Suno words or the onset aligner; ~10 s). The result (and analysis.json) lists `quality` and `steps` that ran.

Suno timings: words with `success=false` / low `p_align` (and non-monotonic outliers) are dropped and interpolated
from confident neighbours, the whole word list is shifted by the lag that best matches the vocal onset envelope
(cross-correlation, ±1 s), then the onset DP re-runs anchored on Suno's confident words (snaps them to real onsets,
re-places the flagged ones). `KARAOKEY_SUNO_REFINE=0` keeps Suno's raw times.

No separation (full mix): f0 and onsets run on a vocal-enhanced mix (HPSS drops drums, a per-bin running low percentile
removes sustained pads/bass, 90-7000 Hz band), f0 frames far below the loud vocals are unvoiced, and the aligner uses
pitch/voicing onsets only (drums leak into broadband flux).

Benchmark (`bench.py`, `synthsong.py`): synthetic songs with ground truth: glottal-pulse singer through vowel formant
filters, consonant noise bursts/plosives/nasal murmurs at syllable onsets, vibrato, portamento, breaths, held line ends,
sung (ad-libs) and echo lines that are not in the ground truth, repeated choruses, reverb; backing = kick/snare/hats,
bass, chord pads in the vocal range. Variants: English female 96 BPM, English male 128 BPM, Polish female 110 BPM.
`--robust`: 30 s intro + 20 s outro with a lead synth, two written-but-unsung lines, chorus written once with `(x2)` and
an empty `[Chorus x2]`. `ctc` modes feed simulated MMS output (+120 ms bias, jitter, late spikes, collapsed words).
`tests/test_bench.py` asserts the reached numbers (catches regressions). Real-song accuracy is not measured here.

Cache: `<libraryDir>/.cache/<audio sha256>/` (stems, f0, alignment) and `.cache/suno/<id>/`.
Models: `%LOCALAPPDATA%\KaraOKEY\models` (override `KARAOKEY_MODELS`).

Env: `KARAOKEY_DEVICE=cpu|dml|cuda`, `KARAOKEY_TORCH_DEVICE=cpu|cuda|xpu`, `KARAOKEY_SEPARATION=vocals|karaoke|fast`, `KARAOKEY_F0=auto|swift|rmvpe|yin`, `KARAOKEY_ALIGN=auto|fallback`,
`KARAOKEY_FALLBACK=onsets|legacy` (fallback aligner), `KARAOKEY_SUNO_REFINE=1|0`,
`KARAOKEY_SEPARATION_MODEL=<audio-separator model file>`, `KARAOKEY_SKIP_SEPARATION=1`.

Extra request params beyond the contract (optional): `instrumentalPath`, `coverPath`, `keySnap` (default true);
extra methods: `cancel {jobId}`, `shutdown`. Import result also carries `status` ("ready"|"needs-review"), `warnings`.

Suno:
- Audio only comes from Suno's own Download endpoint with the user's session (`sunoToken` param, `--suno-token`, or the
  `SUNO_TOKEN` env var). Without a token, pass `sunoUrl` **and** `audioPath` (the MP3/WAV the user downloaded from Suno):
  title/artist/lyrics/cover/style come from Suno, the audio from the file, nothing is downloaded.
- A WAV (or FLAC) from the Download endpoint is kept as `audio.wav`; m4a/ogg are transcoded to MP3.
- `suno_info {urls, sunoToken?}` -> `[{url, id, title, artist, durationSec, coverUrl, hasLyrics, tags}]`, or
  `{url, id?, error, code}` per failed link. `audio_info {paths}` -> `[{path, name, durationSec, title?, artist?, format}]`
  (ID3 title). The import screen uses both to match downloaded files to links.
- `suno_resolve {urls, sunoToken?, maxPages?, maxClips?}` (suno_lists.py): playlist / profile links -> their songs, as
  `{url, kind, id, title, artist, coverUrl, clips: [suno_info entries], total?, truncated?}` or `{url, clips: [], error, code}`.
  Reads `GET /api/playlist/<uuid>?page=N` (`playlist_clips[].clip`) and
  `GET /api/profiles/<handle>?clips_sort_by=created_at&playlists_sort_by=created_at&page=N` (`clips[]`), parsed defensively;
  stops at an empty / repeated page, the reported total, or the caps (40 pages, 500 songs; `truncated: true` then).
- Errors carry `code`: `suno-no-token`, `suno-token-expired` (401/403), `suno-unreachable`; messages say what to do.
- Tokens, JWTs, `__session`/`__client` cookies and signed-URL signatures are redacted from logs, progress events and
  error messages (`util.redact`, installed as a log-record factory).
