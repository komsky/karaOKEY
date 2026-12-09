# KaraOKEY

**AI karaoke for your living room.** Drop in a song (a Suno link or any audio file) plus its lyrics; local AI
separates the vocals, times every syllable and draws the melody as an UltraStar chart. Fix anything in the visual
editor, then sing on a note highway on the big TV and get scored live from your USB mic.

Built for a Windows 11 mini-PC (Intel NUC, Intel Arc GPU) connected to a TV over HDMI, with one USB microphone.
Runs on any Windows 11 PC; the AI analyzer falls back to the CPU when there is no supported GPU.

## Features

- **Sing**: scrolling note highway, live pitch trail, golden notes, per-line ratings, 1-2 players, difficulty levels.
- **Score**: UltraStar-style scoring (notes, golden notes, line bonus) with a results screen.
- **AI import**: Suno link or local audio + lyrics -> vocal separation -> forced alignment of lyrics (English and Polish)
  -> syllables -> pitch tracking -> notes -> `song.txt`, `analysis.json`, stems, cover.
- **Editor**: drag notes, fix timing and pitch, re-run pitch detection for selected lines, save back to the chart.
- **Library**: any UltraStar song folder works (thousands of community charts), plus your imported songs.
  Library folder: `%USERPROFILE%\Music\KaraOKEY` (changeable in Settings).
- **Party mode**, fullscreen 10-foot UI scaled for 1080p and 4K TVs, keyboard and mouse.

## Install (Windows 11)

1. Open the **[nightly release](https://github.com/komsky/karaokey/releases/tag/nightly)** and download
   `KaraOKEY_<version>_x64-setup.exe` (the `.msi` is an alternative installer for the same build).
2. Run it. It installs for the current user, so no admin rights are needed. The installer is not code-signed, so
   SmartScreen may warn: click **More info** -> **Run anyway**.
3. Start **KaraOKEY** from the Start menu.

Every push to the main development branches rebuilds the nightly release automatically. The same files are
also attached to each workflow run under *Actions -> Build -> Artifacts* (you have to be signed in to GitHub to
download them there).

## First run

1. **Microphone**: plug in the USB mic before starting the app and pick it in Settings. The app never asks
   for microphone permission: access is granted automatically.
2. **Set up AI analyzer** (Settings): needed only for importing new songs, not for singing existing charts.
   The app downloads Python 3.11 and the AI packages with the bundled [uv](https://github.com/astral-sh/uv) into
   `%LOCALAPPDATA%\KaraOKEY` (a few GB, several minutes, once). Progress is shown live and logged to
   `%LOCALAPPDATA%\KaraOKEY\logs\analyzer.log`. AI models download on first use into `%LOCALAPPDATA%\KaraOKEY\models`.
3. **Suno token (optional)**: paste your Suno session token in Settings to use Suno's own word timings when importing
   a Suno link (an unofficial endpoint, off by default). Without it, lyrics are aligned locally.
4. Switch to fullscreen (Settings or the fullscreen button) to fill the TV.

To uninstall, use *Settings -> Apps*. Delete `%LOCALAPPDATA%\KaraOKEY` to remove the analyzer and models too.
Your songs stay in the library folder.

## Development

Requirements: Node 22 + pnpm 10, Rust stable, [uv](https://docs.astral.sh/uv/), and the
[Tauri prerequisites](https://v2.tauri.app/start/prerequisites/) for your OS (WebView2 on Windows;
`libwebkit2gtk-4.1-dev` and related packages on Linux).

```bash
pnpm install
pnpm dev                 # browser-only UI at http://127.0.0.1:1420 (web platform: bundled demo charts, no analyzer)
pnpm tauri dev           # desktop app; uses ./analyzer in place for the AI sidecar
pnpm typecheck && pnpm test

cd analyzer && uv sync --extra full && uv run --group dev pytest   # Python analyzer
cd src-tauri && cargo test                                          # Rust shell

pnpm tauri build         # installer: src-tauri/target/release/bundle/{nsis,msi}
```

`pnpm tauri build` runs `scripts/prepare-resources.mjs`, which copies `analyzer/` into the app's resources and, on
Windows, downloads `uv.exe` (`--uv-windows` forces the download on other OSes; `UV_VERSION=x.y.z` pins a version).

Layout: `src/` React + TypeScript UI (chart model, audio engine, scoring, stage, editor, library, party),
`src-tauri/` desktop shell (Rust; commands documented in [`src-tauri/COMMANDS.md`](src-tauri/COMMANDS.md)),
`analyzer/` Python analyzer (NDJSON JSON-RPC over stdio, see [`docs/contracts.md`](docs/contracts.md)),
`.github/workflows/` CI (Windows installer + nightly release, Linux checks).

## License

KaraOKEY's own code is released under the [MIT License](LICENSE), Copyright (c) 2026 komsky and contributors.

Third-party components keep their own licenses. Model weights are **not** shipped in the installer. They are
downloaded on first use, and you are responsible for following their licenses. In particular, the **MMS** alignment
model is **CC-BY-NC 4.0 (non-commercial only)**, so KaraOKEY with AI import is for personal, non-commercial use
unless you swap that model.

## Credits and attribution

**Formats and inspiration**
- [UltraStar](https://usdx.eu/format/) song format (`.txt` charts, `#BPM`/`#GAP`, notes, golden notes), from the
  UltraStar Deluxe community. Ideas from UltraStar Play, UltraSinger, USKMaker, OnKey and Yousician-style note highways.

**App and desktop**
- [Tauri 2](https://tauri.app) and its plugins (fs, dialog, shell, http): MIT / Apache-2.0
- [React](https://react.dev): MIT; [Vite](https://vite.dev): MIT; [Zustand](https://github.com/pmndrs/zustand): MIT
- [PixiJS](https://pixijs.com): MIT
- [pitchy](https://github.com/ianprime0509/pitchy) (McLeod pitch method, live mic pitch): MIT
- [node-qrcode](https://github.com/soldair/node-qrcode): MIT
- [uv](https://github.com/astral-sh/uv) (bundled, installs Python and the analyzer): MIT / Apache-2.0;
  [python-build-standalone](https://github.com/astral-sh/python-build-standalone) Python builds: Python Software Foundation License and others
- Fonts: [Space Grotesk](https://fonts.google.com/specimen/Space+Grotesk) and [Inter](https://rsms.me/inter/): SIL Open Font License 1.1

**Analyzer (Python) and AI models**
- [NumPy](https://numpy.org), [SciPy](https://scipy.org): BSD-3-Clause; [soundfile](https://github.com/bastibe/python-soundfile): BSD-3-Clause (libsndfile: LGPL-2.1)
- [Pyphen](https://github.com/Kozea/Pyphen) hyphenation (syllables): GPL-2.0+ / LGPL-2.1+ / MPL-1.1 (LibreOffice/Hunspell dictionaries)
- [Requests](https://requests.readthedocs.io): Apache-2.0; [Pillow](https://python-pillow.org): MIT-CMU (HPND)
- [ONNX Runtime](https://onnxruntime.ai) and onnxruntime-directml (Intel Arc / DirectX 12 GPUs): MIT
- [SwiftF0](https://github.com/lars76/swift-f0) pitch detection: see upstream license (MIT at the time of writing)
- [RMVPE](https://github.com/Dream-High/RMVPE) vocal pitch estimation (optional): see upstream license
- [python-audio-separator](https://github.com/nomadkaraoke/python-audio-separator): MIT; **Mel-Band RoFormer** vocal
  separation (Kimberley Jensen's vocal model; architecture by ByteDance research): see the model card for its license;
  [Demucs / htdemucs](https://github.com/facebookresearch/demucs) (Meta): MIT. Optional separation profiles, downloaded
  only when picked in Settings: Mel-Band RoFormer **karaoke** model by Gabox (lead vocal only, keeps backing vocals)
  and **UVR-MDX-NET Voc FT** (Ultimate Vocal Remover project, ONNX): community models from audio-separator's model
  list, see their model cards for licenses
- [Qwen3-ASR](https://github.com/QwenLM/Qwen3-ASR) (Alibaba Qwen team) speech and singing recognition, used to write
  down the lyrics of songs imported without them (1.7B and 0.6B, through Transformers' native Qwen3-ASR support):
  **Apache-2.0**
- [MMS](https://github.com/facebookresearch/fairseq/tree/main/examples/mms) multilingual speech model (Meta) used for
  CTC forced alignment of lyrics: **CC-BY-NC 4.0**; [PyTorch](https://pytorch.org): BSD-3-Clause;
  [Hugging Face Transformers / Hub](https://github.com/huggingface/transformers): Apache-2.0
- [Suno](https://suno.com): songs you made on Suno are imported via their public share pages. KaraOKEY is not
  affiliated with Suno. Follow Suno's terms for the content you import.

If we've missed or misattributed something, please open an issue.
