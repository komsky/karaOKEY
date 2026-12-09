"""karaokey-analyzer CLI: `serve` (stdio JSON-RPC) plus direct commands for testing."""
from __future__ import annotations

import argparse
import json
import logging
import os
import sys
import uuid


def main(argv: list[str] | None = None) -> int:
    from .models import setup_hf_env
    from .util import setup_logging

    p = argparse.ArgumentParser(prog="karaokey-analyzer")
    p.add_argument("-v", "--verbose", action="store_true")
    sub = p.add_subparsers(dest="cmd", required=True)
    sub.add_parser("serve", help="NDJSON JSON-RPC on stdin/stdout")
    sub.add_parser("ping")
    sub.add_parser("models")
    dm = sub.add_parser("download-models")
    dm.add_argument("names", nargs="*")
    imp = sub.add_parser("import", help="import one song into a library folder")
    imp.add_argument("--audio", help="audio file; with --suno-url: your MP3/WAV downloaded from Suno (no token needed)")
    imp.add_argument("--vocals")
    imp.add_argument("--instrumental")
    imp.add_argument("--lyrics", help="lyrics .txt file")
    imp.add_argument("--out", required=True, help="library dir")
    imp.add_argument("--suno-url")
    imp.add_argument("--suno-token", default=os.environ.get("SUNO_TOKEN"), help="Suno session token (default: $SUNO_TOKEN)")
    si = sub.add_parser("suno-info", help="title/artist/duration for Suno links")
    si.add_argument("urls", nargs="+")
    si.add_argument("--suno-token", default=os.environ.get("SUNO_TOKEN"))
    imp.add_argument("--title")
    imp.add_argument("--artist")
    imp.add_argument("--language", choices=["en", "pl", "auto"], default="auto")
    imp.add_argument("--quality", choices=["best", "fast"], default="best")
    imp.add_argument("--separation", choices=["vocals", "karaoke", "fast"], help="separation profile (default vocals)")
    imp.add_argument("--asr-model", choices=["qwen3-asr-1.7b", "qwen3-asr-0.6b"], help="lyrics model when no lyrics are given")
    tr = sub.add_parser("transcribe", help="write down the lyrics of a song (vocal stem or full mix)")
    tr.add_argument("audio")
    tr.add_argument("--mix", action="store_true", help="the audio is a full mix (not a separated vocal stem)")
    tr.add_argument("--separate", action="store_true", help="separate the vocals first (audio is a full mix)")
    tr.add_argument("--language", choices=["en", "pl", "auto"], default="auto")
    tr.add_argument("--model", choices=["qwen3-asr-1.7b", "qwen3-asr-0.6b"])
    tr.add_argument("--out", help="also write the lyrics to this .txt file")
    tr.add_argument("--profile", choices=["vocals", "karaoke", "fast"], help="separation profile for --separate")
    sp = sub.add_parser("separate", help="split a song into vocals.wav + instrumental.wav (timed)")
    sp.add_argument("audio")
    sp.add_argument("--out", required=True)
    sp.add_argument("--profile", choices=["vocals", "karaoke", "fast"])
    bp = sub.add_parser("bench", help="timing/pitch benchmark on synthetic songs with ground truth")
    from .bench import add_args as bench_args

    bench_args(bp)
    st = sub.add_parser("self-test", help="the Settings > Run self-test checks; exit 1 if any fails")
    st.add_argument("--steps", nargs="*")
    sy = sub.add_parser("synth", help="write a synthetic test song (mix.wav, vocals.wav, lyrics.txt, truth.json)")
    sy.add_argument("--variant", default="en-female-96")
    sy.add_argument("--out", required=True)
    sc = sub.add_parser("score", help="word timing of an imported synthetic song vs its truth.json")
    sc.add_argument("analysis_json")
    sc.add_argument("truth_json")
    rp = sub.add_parser("repitch")
    rp.add_argument("song_dir")
    rp.add_argument("--lines", type=int, nargs="*")
    args = p.parse_args(argv)

    if sys.platform == "win32":
        for s in (sys.stdin, sys.stderr):
            try:
                s.reconfigure(encoding="utf-8")  # type: ignore[attr-defined]
            except Exception:
                pass
    setup_logging(logging.DEBUG if args.verbose else logging.INFO)
    setup_hf_env()

    if args.cmd == "serve":
        from .server import main_serve

        return main_serve()

    # Native libraries (onnxruntime's "EP Error" banner, torch) print straight to fd 1. Keep the CLI's
    # stdout clean JSON: give results their own handle and point fd 1 at stderr for everything else.
    sys.stdout.flush()
    try:
        real_fd = sys.stdout.fileno() == 1
    except (AttributeError, OSError, ValueError):
        real_fd = False  # stdout is captured in-process (tests): leave it alone
    if real_fd:
        _result_out = os.fdopen(os.dup(1), "w", encoding="utf-8", buffering=1)
        os.dup2(2, 1)
        sys.stdout = sys.stderr
    else:
        _result_out = sys.stdout

    def emit(obj):
        _result_out.write(json.dumps(obj, ensure_ascii=False) + "\n")
        _result_out.flush()

    if args.cmd == "ping":
        from .server import Server

        emit(Server(sys.stdout.buffer).ping({}, 0))
    elif args.cmd == "models":
        from .models import list_models

        emit(list_models())
    elif args.cmd == "download-models":
        from .models import download_models
        from .util import Job

        emit(download_models(args.names or None, Job("models", emit)))
    elif args.cmd == "import":
        from .pipeline import import_song
        from .util import Job

        params = {"jobId": "cli-" + uuid.uuid4().hex[:6], "libraryDir": args.out, "audioPath": args.audio,
                  "vocalsPath": args.vocals, "instrumentalPath": args.instrumental, "sunoUrl": args.suno_url,
                  "sunoToken": args.suno_token, "title": args.title, "artist": args.artist, "language": args.language,
                  "quality": args.quality, "separation": args.separation, "asrModel": args.asr_model}
        if args.lyrics:
            with open(args.lyrics, encoding="utf-8-sig") as f:
                params["lyrics"] = f.read()
        params = {k: v for k, v in params.items() if v}
        try:
            emit(import_song(params, Job(params["jobId"], lambda e: None)))
        except Exception as e:
            from .util import redact

            emit({"error": {"message": redact(str(e)), **({"code": e.code} if isinstance(getattr(e, "code", None), str) else {})}})
            return 1
    elif args.cmd == "transcribe":
        import tempfile
        import time
        from pathlib import Path

        from .audio import load_audio
        from .transcribe import transcribe
        from .util import Job

        job = Job("cli-transcribe", lambda e: None)
        t0 = time.monotonic()
        path, separated, sep_sec = args.audio, not args.mix, None
        with tempfile.TemporaryDirectory() as td:
            if args.separate:
                from .separate import separate

                v, _i, model = separate(Path(path), Path(td), job, profile=args.profile)
                sep_sec = round(time.monotonic() - t0, 1)
                if v is None:
                    emit({"error": {"message": "separation failed"}})
                    return 1
                path, separated = str(v), True
            audio, sr = load_audio(path)
            t1 = time.monotonic()
            t = transcribe(audio, sr, separated=separated, language=None if args.language == "auto" else args.language,
                           model=args.model, job=job)
        out = t.to_json()
        out["seconds"] = {"separation": sep_sec, "transcription": round(time.monotonic() - t1, 1)}
        if args.out:
            Path(args.out).write_text(t.lyrics, encoding="utf-8")
        emit(out)
    elif args.cmd == "separate":
        import time
        from pathlib import Path

        from .device import accelerator_summary
        from .separate import separate

        t0 = time.monotonic()
        v, i, model = separate(Path(args.audio), Path(args.out), None, profile=args.profile)
        emit({"vocals": str(v) if v else None, "instrumental": str(i) if i else None, "model": model,
              "seconds": round(time.monotonic() - t0, 1), "device": accelerator_summary()})
        if v is None:
            return 1
    elif args.cmd == "suno-info":
        from .suno import suno_info

        emit(suno_info(args.urls, args.suno_token))
    elif args.cmd == "bench":
        from .bench import run_args

        logging.getLogger().setLevel(logging.WARNING)
        return run_args(args)
    elif args.cmd == "self-test":
        from .selftest import self_test
        from .util import Job

        res = self_test({"steps": args.steps} if args.steps else {}, Job("self-test", lambda e: None))
        emit(res)
        return 0 if res["ok"] else 1
    elif args.cmd == "synth":
        from .bench import write_synth

        emit(write_synth(args.variant, args.out))
    elif args.cmd == "score":
        from .bench import score_import

        emit(score_import(args.analysis_json, args.truth_json))
    elif args.cmd == "repitch":
        from .repitch import repitch

        emit(repitch(args.song_dir, args.lines))
    return 0
