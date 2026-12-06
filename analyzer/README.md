# karaokey-analyzer

Python sidecar for KaraOKEY: turns a Suno link or an audio file + lyrics into an UltraStar song folder
(`song.txt`, `analysis.json`, `meta.json`, `cover.jpg`, stems). Protocol: see `docs/contracts.md`.

```
uv sync --extra full            # everything (torch CPU, audio-separator, transformers, rmvpe); `uv sync` = core only
uv run karaokey-analyzer serve  # NDJSON JSON-RPC on stdin/stdout, logs on stderr
uv run karaokey-analyzer import --audio song.mp3 --lyrics lyrics.txt --out "%USERPROFILE%\Music\KaraOKEY" [--vocals v.wav] [--suno-url URL --suno-token TOKEN]
uv run karaokey-analyzer import --suno-url URL --audio "Song title.mp3" --out ...   # Suno metadata + your downloaded MP3, no token
uv run karaokey-analyzer suno-info URL [URL...]                                   # title/artist/duration per link
uv run karaokey-analyzer ping | models | download-models | repitch <songDir> --lines 0 3
uv run --group dev pytest
```

Pipeline: Suno clip JSON / CDN download (+ unofficial aligned-lyrics endpoint when a token is given)
-> Mel-Band RoFormer separation (audio-separator; htdemucs fallback; full mix if none)
-> word timing: Suno aligned words > MMS CTC forced alignment (torch, CPU) > model-free fallback
(lines/syllables distributed over voiced regions + pitch onsets)
-> pyphen syllables (en_US / pl_PL) -> SwiftF0 f0 at 10 ms (RMVPE if its model is installed; numpy YIN last resort)
-> notes (median pitch per syllable, melisma splits, octave fix, key snap, golden notes), BPM 500 (30 ms beats), GAP = first note.

Cache: `<libraryDir>/.cache/<audio sha256>/` (stems, f0, alignment) and `.cache/suno/<id>/`.
Models: `%LOCALAPPDATA%\KaraOKEY\models` (override `KARAOKEY_MODELS`).

Env: `KARAOKEY_DEVICE=cpu|dml|cuda`, `KARAOKEY_F0=auto|swift|rmvpe|yin`, `KARAOKEY_ALIGN=auto|fallback`,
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
- Errors carry `code`: `suno-no-token`, `suno-token-expired` (401/403), `suno-unreachable`; messages say what to do.
- Tokens, JWTs, `__session`/`__client` cookies and signed-URL signatures are redacted from logs, progress events and
  error messages (`util.redact`, installed as a log-record factory).
