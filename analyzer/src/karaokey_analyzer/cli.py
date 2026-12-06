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
    bp = sub.add_parser("bench", help="timing/pitch benchmark on synthetic songs with ground truth")
    bp.add_argument("--variant", action="append")
    bp.add_argument("--mode", action="append")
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

    def emit(obj):
        print(json.dumps(obj, ensure_ascii=False), flush=True)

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
                  "sunoToken": args.suno_token, "title": args.title, "artist": args.artist, "language": args.language}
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
    elif args.cmd == "suno-info":
        from .suno import suno_info

        emit(suno_info(args.urls, args.suno_token))
    elif args.cmd == "bench":
        from .bench import MODES, run

        logging.getLogger().setLevel(logging.WARNING)
        run(args.variant, tuple(args.mode or MODES))
    elif args.cmd == "repitch":
        from .repitch import repitch

        emit(repitch(args.song_dir, args.lines))
    return 0
