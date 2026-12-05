# karaokey-analyzer

Python sidecar for KaraOKEY: turns a Suno link or an audio file + lyrics into an UltraStar song folder
(`song.txt`, `analysis.json`, `meta.json`, `cover.jpg`, stems). Protocol: see `docs/contracts.md`.

```
uv sync --extra full            # everything (torch CPU, audio-separator, transformers, rmvpe); `uv sync` = core only
uv run karaokey-analyzer serve  # NDJSON JSON-RPC on stdin/stdout, logs on stderr
uv run karaokey-analyzer import --audio song.mp3 --lyrics lyrics.txt --out "%USERPROFILE%\Music\KaraOKEY" [--vocals v.wav] [--suno-url URL --suno-token TOKEN]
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
