"""The import pipeline: Suno/file -> separate -> align -> syllables -> f0 -> notes -> song folder."""
from __future__ import annotations

import datetime as _dt
import json
import logging
import os
import re
import shutil
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Optional

import numpy as np

from . import __version__
from .align import AlignedWord, align_ctc, align_fallback, align_suno, ctc_available, fix_monotonic
from .audio import load_audio
from .f0 import F0Track, compute_f0
from .lyrics import LANGUAGE_NAMES, Lyrics, detect_language, parse_lyrics
from .notes import build_notes
from .syllables import syllabify, syllable_count
from .ultrastar import ChartHeader, write_song_txt
from .util import Job, read_json, sanitize_filename, sha256_file, sha256_text, write_json

log = logging.getLogger(__name__)
CACHE_VERSION = "2"


class ImportError_(RuntimeError):
    pass


def _ext(path: Path, default: str = ".mp3") -> str:
    e = path.suffix.lower()
    return e if re.fullmatch(r"\.[a-z0-9]{2,5}", e or "") else default


def _split_artist_title(stem: str) -> tuple[Optional[str], str]:
    m = re.match(r"^\s*(.+?)\s+-\s+(.+?)\s*$", stem)
    return (m.group(1), m.group(2)) if m else (None, stem.strip())


def import_song(params: dict, job: Optional[Job] = None) -> dict:
    job = job or Job(params.get("jobId", ""))
    lib = Path(params["libraryDir"]).expanduser()
    lib.mkdir(parents=True, exist_ok=True)
    cache_root = lib / ".cache"
    cache_root.mkdir(exist_ok=True)
    warnings: list[str] = []
    # quality: "best" = separation + forced aligner when installed; "fast" = full mix (vocal-enhanced) + Suno words
    # or the model-free aligner, ~10 s per song. Unknown/missing -> "best" (each step still falls back if missing).
    quality = "fast" if str(params.get("quality", "best")).lower() == "fast" else "best"
    steps: list[str] = []

    title = (params.get("title") or "").strip()
    artist = (params.get("artist") or "").strip()
    lyrics_text: str = params.get("lyrics") or ""
    source = "file"
    suno_id: Optional[str] = None
    style_tags: Optional[str] = None
    cover_src: Optional[Path] = None
    suno_raw_words: Any = None

    # ---------------------------------------------------------------- download
    job.progress("download", 0.01, "starting")
    if params.get("sunoUrl"):
        from .suno import SunoClient, SunoUnreachable, parse_suno_id

        suno_id = parse_suno_id(params["sunoUrl"])
        if not suno_id:
            raise ImportError_(f"not a Suno song link: {params['sunoUrl']}")
        source = "suno"
        steps.append("suno-info")
        sdir = cache_root / "suno" / suno_id
        sdir.mkdir(parents=True, exist_ok=True)
        client = SunoClient(params.get("sunoToken"))  # falls back to the SUNO_TOKEN env var
        user_audio = bool(params.get("audioPath"))
        job.progress("download", 0.02, "fetching song info from Suno")
        clip = client.get_clip(suno_id)
        clip_cache = sdir / "clip.json"
        if clip.title or clip.lyrics:
            write_json(clip_cache, clip.to_json())
        elif clip_cache.exists():
            cached = read_json(clip_cache)
            for k in ("title", "artist", "lyrics", "tags"):
                if not getattr(clip, k):
                    setattr(clip, k, cached.get(k, ""))
        elif client.unreachable:
            if not user_audio or not lyrics_text.strip():
                raise SunoUnreachable("no connection")
            warnings.append("Couldn't reach Suno: title, cover and style tags are missing")
        title = title or clip.title
        artist = artist or clip.artist
        lyrics_text = lyrics_text or clip.lyrics
        style_tags = clip.tags or None
        if user_audio:
            # the user attached the MP3/WAV they downloaded from Suno: no audio download, no token needed
            audio_path = Path(params["audioPath"])
            job.progress("download", 0.03, "using your downloaded audio file")
        else:
            audio_path = _cached_suno_audio(sdir)
            if audio_path is None:
                job.progress("download", 0.03, "downloading audio")
                audio_path = _download_suno_audio(client, clip, sdir, lambda f: job.progress("download", 0.03 + 0.06 * f))
                steps.append("download:audio")
        cover = sdir / "cover.img"
        if not cover.exists() and clip.image_url:
            try:
                client.download(clip.image_url, cover)
            except Exception as e:
                log.warning("cover download failed: %s", e)
        if cover.exists():
            cover_src = cover
        if client.has_token:
            aligned_cache = sdir / "aligned_lyrics.json"
            job.progress("download", 0.09, "fetching Suno word timings")
            raw = client.aligned_raw(suno_id)
            if raw is not None:
                write_json(aligned_cache, raw)
            elif aligned_cache.exists():
                raw = read_json(aligned_cache)
            suno_raw_words = raw
            if raw is not None:
                steps.append("suno-word-timings")
            if raw is None:
                warnings.append("Suno word timings unavailable (token invalid or expired?); aligned locally")
        if params.get("coverPath"):
            cover_src = Path(params["coverPath"])
    elif params.get("audioPath"):
        audio_path = Path(params["audioPath"])
        if params.get("coverPath"):
            cover_src = Path(params["coverPath"])
    else:
        raise ImportError_("import needs sunoUrl or audioPath")
    audio_path = Path(audio_path)
    if not audio_path.exists():
        raise ImportError_(f"audio file not found: {audio_path}")
    if not title:
        a, t = _split_artist_title(audio_path.stem if (source == "file" or params.get("audioPath")) else "Untitled")
        title = t
        artist = artist or (a or "")
    artist = artist or ("Suno" if source == "suno" else "Unknown Artist")
    job.check()

    # ---------------------------------------------------------------- ingest
    job.progress("ingest", 0.10, "reading audio")
    audio_hash = sha256_file(audio_path)
    cdir = cache_root / audio_hash[:32]
    cdir.mkdir(exist_ok=True)
    mix, sr = load_audio(audio_path)
    duration = len(mix) / sr
    song_dir = _song_dir(lib, artist, title, audio_hash)
    song_dir.mkdir(parents=True, exist_ok=True)
    audio_name = "audio" + _ext(audio_path)
    if not (song_dir / audio_name).exists() or sha256_file(song_dir / audio_name) != audio_hash:
        shutil.copyfile(audio_path, song_dir / audio_name)
    job.progress("ingest", 0.14, f"{duration:.0f} s of audio")
    job.check()

    # ---------------------------------------------------------------- separate
    vocals_name: Optional[str] = None
    inst_name: Optional[str] = None
    if params.get("vocalsPath"):
        vp = Path(params["vocalsPath"])
        if not vp.exists():
            raise ImportError_(f"vocals file not found: {vp}")
        separation = "suno-stem"
        vocals_name = "vocals" + _ext(vp, ".wav")
        shutil.copyfile(vp, song_dir / vocals_name)
        vocals_src: Optional[Path] = vp
        vocals_key = sha256_file(vp)[:16]
        if params.get("instrumentalPath") and Path(params["instrumentalPath"]).exists():
            ip = Path(params["instrumentalPath"])
            inst_name = "instrumental" + _ext(ip, ".wav")
            shutil.copyfile(ip, song_dir / inst_name)
        job.progress("separate", 0.55, "using the provided vocal stem")
        steps.append("separate:provided-stem")
    else:
        from .separate import profile_name

        profile = profile_name(params.get("separation"))
        # one cache per profile: the default keeps the old location so existing caches stay valid
        sep_meta = cdir / ("separation.json" if profile == "vocals" else f"separation-{profile}.json")
        stems = cdir / ("stems" if profile == "vocals" else f"stems-{profile}")
        v, i, separation = None, None, "none"
        if sep_meta.exists():
            m = read_json(sep_meta)
            if m.get("model") != "none" and (stems / "vocals.wav").exists() and (stems / "instrumental.wav").exists():
                v, i, separation = stems / "vocals.wav", stems / "instrumental.wav", m["model"]
                job.progress("separate", 0.55, "vocal separation cached")
                steps.append(f"separate:cached-{separation}")
        if v is None and quality == "fast":
            job.progress("separate", 0.55, "quick import: no AI separation, using the vocal-enhanced full mix")
            steps.append("separate:skipped-quick")
        elif v is None and os.environ.get("KARAOKEY_SKIP_SEPARATION") != "1":
            from .separate import separate

            job.progress("separate", 0.16, "separating vocals from the backing track")
            v, i, separation = separate(audio_path, stems, job, profile=profile)
            write_json(sep_meta, {"model": separation})
            steps.append(f"separate:{separation}")
        if v is not None and i is not None:
            vocals_name, inst_name = "vocals.wav", "instrumental.wav"
            shutil.copyfile(v, song_dir / vocals_name)
            shutil.copyfile(i, song_dir / inst_name)
            vocals_src = v
            vocals_key = "sep-" + separation
        elif quality == "fast":
            vocals_src = None
            vocals_key = "mix"
            separation = "none"
        else:
            warnings.append("vocal separation unavailable; analysed the full mix (pitch may be less accurate)")
            vocals_src = None
            vocals_key = "mix"
            separation = "none"
        job.progress("separate", 0.55, f"separation: {separation}")
    job.check()

    # ---------------------------------------------------------------- f0 (needed by aligner fallback + syllables)
    job.progress("align", 0.56, "tracking the vocal melody")
    if vocals_src is not None:
        voc, vsr = load_audio(vocals_src)
    else:
        voc, vsr = mix, sr
    sig, ssr = vocal_signal(voc, vsr, vocals_src is not None)
    f0_cache = cdir / f"f0-{vocals_key}-v{CACHE_VERSION}.npz"
    if f0_cache.exists():
        f0 = F0Track.load(f0_cache)
    else:
        f0 = vocal_f0(sig, ssr, vocals_src is not None, duration)
        f0.save(f0_cache)
    steps.append(f"f0:{f0.engine}" + ("" if vocals_src is not None else "-enhanced-mix"))
    # pad/trim f0 to the mix duration so indices line up with song time
    n_need = int(np.ceil(duration / f0.hop))
    if len(f0.hz) < n_need:
        f0 = F0Track(f0.hop, np.concatenate([f0.hz, np.zeros(n_need - len(f0.hz))]), f0.engine)
    job.check()

    # ---------------------------------------------------------------- lyrics (given, Suno, or transcribed)
    lyrics = parse_lyrics(lyrics_text)
    suno_words = None
    if suno_raw_words is not None:
        from .suno import parse_aligned_words

        suno_words = parse_aligned_words(suno_raw_words) or None
    lyrics_source = "suno" if source == "suno" and (lyrics.lines or suno_words) and not params.get("lyrics") else "provided"
    transcript_lang: Optional[str] = None
    if not lyrics.lines and not suno_words:
        t = transcribe_lyrics(params, cdir, vocals_key, voc, vsr, vocals_src is not None, quality, job, warnings, steps)
        lyrics_text, transcript_lang = t.lyrics, t.language
        lyrics = parse_lyrics(lyrics_text)
        lyrics_source = "transcribed"
        (song_dir / "lyrics.txt").write_text(lyrics_text, encoding="utf-8", newline="\n")
    job.check()

    # ---------------------------------------------------------------- align + syllables + notes
    if params.get("language") in ("en", "pl"):
        lang = params["language"]
    elif transcript_lang in ("en", "pl"):
        lang = transcript_lang
    else:
        lang = detect_language(lyrics_text or " ".join(w.text for w in suno_words or []))
    akey = sha256_text(lyrics.text + "|" + vocals_key)[:16]
    res = analyze(f0, lyrics, lang, duration, sig, ssr, ctc_audio=(voc, vsr), suno_words=suno_words, ctc_cache=cdir / f"align-ctc-{akey}.json",
                  job=job, warnings=warnings, key_snap=params.get("keySnap", True), separated=vocals_src is not None,
                  allow_ctc=False if quality == "fast" else None, steps=steps)
    lyrics, words, notes, key = res.lyrics, res.words, res.notes, res.key
    align_src, align_detail = res.align_src, res.align_detail
    if not notes:
        raise ImportError_("no notes could be created")
    job.check()

    # ---------------------------------------------------------------- write chart
    job.progress("chart", 0.93, "writing song files")
    sections = []
    seen_lines = set()
    for w in words:
        if w.line in seen_lines:
            continue
        seen_lines.add(w.line)
        sec = lyrics.lines[w.line].section if w.line < len(lyrics.lines) else None
        if sec:
            sections.append({"name": sec, "start": round(w.start, 3)})
    preview = next((s["start"] for s in sections if "chorus" in s["name"].lower()), None)
    cover_name = _write_cover(song_dir, cover_src, title, artist)
    header = ChartHeader(
        title=title, artist=artist, language=LANGUAGE_NAMES.get(lang, lang), audio=audio_name,
        vocals=vocals_name, instrumental=inst_name, cover=cover_name,
        preview_start=preview,
    )
    text, gap = write_song_txt(header, notes, tracks=lyrics.line_tracks(), track_names=lyrics.track_names())
    meta_path = song_dir / "meta.json"
    if (song_dir / "song.txt").exists() and meta_path.exists():
        try:
            if read_json(meta_path).get("edited"):
                shutil.copyfile(song_dir / "song.txt", song_dir / "song.edited-backup.txt")
        except Exception:
            pass
    (song_dir / "song.txt").write_text(text, encoding="utf-8", newline="\n")
    analysis = {
        "version": 1,
        "audioHash": audio_hash,
        "durationSec": round(duration, 3),
        "words": [w.to_json() for w in words],
        "sections": sections,
        "f0": {"hopSec": f0.hop, "hz": [round(float(x), 1) for x in f0.hz[:n_need]]},
        "alignmentSource": align_src,
        "separation": separation,
        # extra (non-contract) diagnostics
        "alignmentDetail": align_detail,
        "lyricsSource": lyrics_source,
        "quality": quality,
        "steps": steps,
        "f0Engine": f0.engine,
        "language": lang,
        "analyzerVersion": __version__,
    }
    if key:
        analysis["key"] = key
    if lyrics.is_duet:
        names = lyrics.track_names()
        analysis["duet"] = {"P1": names[0], "P2": names[1], "lineTracks": [list(t) for t in lyrics.line_tracks()]}
    write_json(song_dir / "analysis.json", analysis)
    meta = {"source": source, "importedAt": _dt.datetime.now(_dt.timezone.utc).isoformat(timespec="seconds"), "edited": False,
            "lyricsSource": lyrics_source}
    if suno_id:
        meta["sunoId"] = suno_id
    if style_tags:
        meta["styleTags"] = style_tags
    write_json(meta_path, meta)
    low = sum(1 for w in words if w.confidence < 0.5)
    status = "needs-review" if align_detail == "fallback-vocal-activity" or low > 0.25 * max(1, len(words)) else "ready"
    if lyrics_source == "transcribed":
        status = "needs-review"  # machine-heard lyrics: worth a look in the editor before the party
    job.progress("done", 1.0, f"imported {artist} - {title}", songId=song_dir.name)
    return {
        "songDir": str(song_dir), "songId": song_dir.name, "status": status,
        "alignmentSource": align_src, "alignmentDetail": align_detail, "separation": separation,
        "notes": len(notes), "warnings": warnings, "quality": quality, "steps": steps,
        "lyricsSource": lyrics_source, "language": lang,
    }


def transcribe_lyrics(params: dict, cdir: Path, vocals_key: str, voc: np.ndarray, vsr: int, separated: bool,
                      quality: str, job: Job, warnings: list[str], steps: list[str]):
    """No lyrics pasted and none from Suno: hear them (transcribe.py). Cached per audio + stem + model + language."""
    from .transcribe import Transcript, model_name, transcribe, transcribe_available

    if params.get("transcribe") is False:
        raise ImportError_("no lyrics: paste the song's lyrics (Suno lyrics with [Verse]/[Chorus] tags are fine)")
    if not transcribe_available():
        raise ImportError_("no lyrics: paste the song's lyrics, or repair the AI analyzer in Settings to get "
                           "automatic lyrics recognition")
    forced = params.get("language") if params.get("language") in ("en", "pl") else None
    name = model_name(params.get("asrModel"), quality)
    tcache = cdir / f"transcript-{name}-{forced or 'auto'}-{vocals_key}-v1.json"
    if tcache.exists():
        t = Transcript.from_json(read_json(tcache))
        job.progress("transcribe", 0.6, "lyrics transcription cached")
        steps.append(f"transcribe:cached-{t.engine}")
    else:
        job.progress("transcribe", 0.56, "no lyrics given: listening to the vocals to write them down")
        try:
            t = transcribe(voc, vsr, separated=separated, language=forced, model=name, quality=quality, job=job)
        except Exception as e:
            if e.__class__.__name__ == "Cancelled":
                raise
            log.warning("transcription failed", exc_info=True)
            raise ImportError_(f"couldn't transcribe the lyrics ({e}); paste them instead") from e
        if t.lyrics.strip():
            write_json(tcache, t.to_json())
        steps.append(f"transcribe:{t.engine}")
    if not t.lyrics.strip():
        raise ImportError_("couldn't hear any sung words in this song (instrumental?); paste the lyrics to import it")
    if not separated:
        warnings.append("lyrics were transcribed from the full mix (no vocal separation): expect more mistakes")
    warnings.append(f"lyrics were transcribed automatically ({len(t.lines)} lines, {t.language}): check them in the editor")
    return t


MIX_GATE_DB = -12.0


def _mix_params():
    from .align import OnsetAlignParams

    # full mix: patchy f0 -> loud frames count as activity; harmonic flux weighted down; voicing onsets lag more
    return OnsetAlignParams(flux_w=0.3, energy_active_db=-8.0, voiced_lead=0.05)


MIX_ALIGN_PARAMS = _mix_params()


def vocal_signal(audio: np.ndarray, sr: int, separated: bool) -> tuple[np.ndarray, int]:
    """What the model-free steps (f0, onsets) listen to: the vocal stem as is, or a vocal-enhanced full mix
    (drums and sustained accompaniment suppressed) when there is no separation."""
    if separated:
        return audio, sr
    from .onsets import SR as ESR, vocal_enhance

    return vocal_enhance(audio, sr), ESR


def vocal_f0(audio: np.ndarray, sr: int, separated: bool, duration: float) -> F0Track:
    """f0 of `vocal_signal(...)` padded to `duration`. Without separation, frames whose enhanced vocal-band
    energy is far below the loud vocals are unvoiced (pads/bass that survived the enhancer)."""
    f0 = compute_f0(audio, sr)
    if not separated:
        from .f0 import _drop_short
        from .onsets import vocal_features

        e = vocal_features(audio, sr).energy_db
        m = min(len(e), len(f0.hz))
        hz = f0.hz.copy()
        hz[:m][e[:m] < MIX_GATE_DB] = 0.0
        f0 = F0Track(f0.hop, _drop_short(hz, 4), f0.engine)
    n_need = int(np.ceil(duration / f0.hop))
    if len(f0.hz) < n_need:
        f0 = F0Track(f0.hop, np.concatenate([f0.hz, np.zeros(n_need - len(f0.hz))]), f0.engine)
    return f0


@dataclass
class Analysis:
    lyrics: Lyrics
    words: list[AlignedWord]
    sylls: list
    notes: list
    key: Optional[str]
    align_src: str
    align_detail: str


def analyze(f0: F0Track, lyrics: Lyrics, lang: str, duration: float, audio: np.ndarray, sr: int, *,
            suno_words=None, ctc_cache: Optional[Path] = None, job: Optional[Job] = None,
            warnings: Optional[list[str]] = None, key_snap: bool = True, separated: bool = True,
            allow_ctc: Optional[bool] = None, ctc_audio: Optional[tuple[np.ndarray, int]] = None,
            ctc_words: Optional[list[AlignedWord]] = None, steps: Optional[list[str]] = None) -> Analysis:
    """Word timing (Suno > CTC > fallback) -> refine_alignment -> syllables -> notes. `audio` is the vocal stem
    (or the mix when `separated` is False) at `sr`; f0 must cover `duration`. `ctc_words`: forced-aligner output
    computed elsewhere (tests / bench). `steps` collects what ran."""
    steps = steps if steps is not None else []
    job = job or Job("analyze")
    warnings = warnings if warnings is not None else []
    words: Optional[list[AlignedWord]] = None
    align_src = "ctc"
    align_detail = ""
    if suno_words:
        try:
            job.progress("align", 0.6, "using Suno's word timings")
            lyrics, words = align_suno(lyrics, suno_words, duration)
            align_src, align_detail = "suno", "suno-aligned-lyrics"
        except Exception as e:
            warnings.append(f"Suno timings unusable ({e}); aligned locally")
            words = None
    if allow_ctc is None:
        allow_ctc = os.environ.get("KARAOKEY_ALIGN", "auto") != "fallback"
    if words is None and ctc_words is not None:
        words = [AlignedWord(w.word, w.start, w.end, w.confidence, w.line) for w in ctc_words]
        align_src, align_detail = "ctc", "mms-ctc"
    if words is None:
        if ctc_cache is not None and ctc_cache.exists():
            words = [AlignedWord(**w) for w in read_json(ctc_cache)]
            align_src, align_detail = "ctc", "mms-ctc"
        elif allow_ctc and ctc_available():
            try:
                job.progress("align", 0.6, "aligning lyrics to the vocals (MMS forced aligner)")
                ca, csr = ctc_audio if ctc_audio is not None else (audio, sr)
                words = align_ctc(ca, csr, lyrics, job)
                if ctc_cache is not None:
                    write_json(ctc_cache, [w.to_json() for w in words])
                align_src, align_detail = "ctc", "mms-ctc"
            except Exception as e:
                if e.__class__.__name__ == "Cancelled":
                    raise
                log.warning("CTC alignment failed: %s", e)
                warnings.append(f"forced alignment failed ({e}); used rough timing from vocal activity")
        elif allow_ctc:
            warnings.append("forced aligner not installed; used rough timing from vocal activity (check in the editor)")
    if words is None:
        job.progress("align", 0.7, "estimating word timing from vocal activity")
        words = None
        if os.environ.get("KARAOKEY_FALLBACK", "onsets") == "onsets":
            from .align import align_onsets
            from .onsets import vocal_features

            from .align import OnsetAlignParams

            feats = _features(audio, sr, f0, separated)
            prm = OnsetAlignParams() if separated else MIX_ALIGN_PARAMS
            words = align_onsets(lyrics, lang, duration, f0.hop, f0.voiced, feats.onset, feats.energy_db, f0.hz,
                                 prm) or None
        if words is None:
            words = align_fallback(f0.voiced, f0.hop, lyrics, lang, duration, f0.hz)
        align_src, align_detail = "ctc", "fallback-vocal-activity"
    steps.append("align:" + {"suno-aligned-lyrics": "suno", "mms-ctc": "mms-ctc"}.get(align_detail, "onsets"))
    if align_detail != "fallback-vocal-activity":  # the fallback is already placed on the audio's onsets
        job.progress("align", 0.72, "fitting word timing to the vocal onsets")
        words = refine_alignment(words, lyrics, lang, duration, f0, audio, sr, separated, align_detail, steps)
    _trim_to_voiced(words, f0)
    job.progress("align", 0.75, f"aligned {len(words)} words ({align_detail})")
    job.check()

    job.progress("syllables", 0.78, "splitting syllables")
    from .align import onset_candidates

    sylls = syllabify(words, lang, f0.midi(), f0.hop, onset_candidates(f0.hz, f0.hop))
    job.progress("pitch", 0.84, f"pitch: {f0.engine}")
    job.progress("notes", 0.88, "building notes")
    notes, key = build_notes(sylls, f0, key_snap=key_snap)
    mark_rap(notes, lyrics)
    unsung = sorted({w.line for w in words if w.unsung})
    if unsung:
        # written but not sung (Suno skipped them): keep the text in the chart as unscored freestyle notes
        for n in notes:
            if n.line in unsung:
                n.kind = "freestyle"
        warnings.append(f"{len(unsung)} lyric line(s) don't seem to be sung (kept as freestyle notes; check in the editor)")
        steps.append(f"unsung-lines:{len(unsung)}")
    steps.append("notes" + ("+duet" if lyrics.is_duet else ""))
    return Analysis(lyrics, words, sylls, notes, key, align_src, align_detail)


def mark_rap(notes: list, lyrics: Lyrics) -> None:
    """Lines tagged spoken / rap / whisper become UltraStar rap notes (R, golden -> G)."""
    for n in notes:
        if 0 <= n.line < len(lyrics.lines) and lyrics.lines[n.line].rap:
            n.kind = "rapGolden" if n.kind == "golden" else "rap"


def _features(audio: np.ndarray, sr: int, f0: F0Track, separated: bool = True):
    """Onset/energy features. On a full mix the broadband flux is mostly drums: use the flux on the f0's
    harmonics instead."""
    from .onsets import harmonic_flux, vocal_features

    feats = vocal_features(audio, sr)
    if not separated:
        feats.onset = harmonic_flux(audio, sr, f0.hz)
    return feats


def flag_doubtful(words: list[AlignedWord], min_len: float = 0.06) -> None:
    """Aligner words that are collapsed (near zero length, typical of CTC/Suno misses) or jump backwards
    relative to their neighbours get a low confidence, so refinement re-places them from the audio."""
    for i, w in enumerate(words):
        if w.end - w.start < min_len:
            w.confidence = min(w.confidence, 0.3)
        if 0 < i < len(words) - 1:
            a, c = words[i - 1], words[i + 1]
            if w.start < a.start - 0.05 and c.start >= a.start:
                w.confidence = min(w.confidence, 0.3)


# the forced-aligner guard (refine_alignment): how far (s) a CTC word may start from the model-free onset alignment
# before it stops anchoring (the onset DP is less reliable on a full mix: a wider margin there)
GUARD_TOL = 0.5
GUARD_TOL_MIX = 1.0
GUARD_CONF = 0.4  # below OnsetAlignParams.anchor_min_conf: no anchor pull, but not "doubted" (< 0.35) either


def guard_with_onsets(words: list[AlignedWord], ref: list[AlignedWord], tol: float = GUARD_TOL,
                      line_frac: float = 0.5, all_frac: float = 0.5, conf: float = GUARD_CONF) -> int:
    """Cross-check a forced aligner's words against the model-free onset alignment `ref` of the same audio, in place.

    MMS CTC on singing is mostly exact, but it drops whole runs of words seconds away from where they are sung
    (into a neighbouring line or an instrumental gap) with ordinary confidence, and the anchored onset DP then
    follows them. The onset DP alone does not make that kind of error (it slips by a few hundred ms inside a
    line, rarely more). So a word whose start is more than `tol` s from the onset alignment's, and every word of a line where
    more than `line_frac` of the words are, stops anchoring: it gets `conf` (below the DP's anchor threshold) and
    the onset alignment's times, and the audio places it. Words that agree keep the aligner's timing and confidence:
    they fix the onset DP's in-line slips. When more than `all_frac` of all words disagree the aligner failed on
    this audio and no word anchors. Words the onset DP left unsung are not judged. Returns the count demoted."""
    if not ref or len(ref) != len(words):
        return 0
    bad = [not r.unsung and abs(w.start - r.start) > tol for w, r in zip(words, ref)]
    by_line: dict[int, list[int]] = {}
    for i, w in enumerate(words):
        by_line.setdefault(w.line, []).append(i)
    for idx in by_line.values():
        judged = [i for i in idx if not ref[i].unsung]
        if judged and sum(bad[i] for i in judged) > line_frac * len(judged):
            for i in judged:
                bad[i] = True
    judged_all = sum(1 for r in ref if not r.unsung)
    if sum(bad) > all_frac * max(1, judged_all):
        bad = [True] * len(words)
    n = 0
    for i, (w, r) in enumerate(zip(words, ref)):
        if bad[i]:
            w.start, w.end, w.syl_bounds = r.start, r.end, None
            w.confidence = min(w.confidence, conf) if r.unsung else conf
            n += 1
    fix_monotonic(words)
    return n


def refine_alignment(words: list[AlignedWord], lyrics: Lyrics, lang: str, duration: float, f0: F0Track,
                     audio: np.ndarray, sr: int, separated: bool, source: str = "",
                     steps: Optional[list[str]] = None) -> list[AlignedWord]:
    """One post-process for every aligner's output (Suno words, MMS CTC, ...):
    1. collapsed / out-of-order words are flagged (low confidence),
    2. global offset sync: the lag that best matches the word onsets to the vocal onset envelope (+-1 s),
       MMS CTC only: words far from the model-free onset alignment stop anchoring (`guard_with_onsets`),
    3. anchored onset DP over the whole song: confident words snap to real onsets, flagged words are re-placed
       from the audio, lines are repaired (silence inside a line, held line ends).
    `KARAOKEY_REFINE=0` (or `KARAOKEY_SUNO_REFINE=0` for Suno) keeps the aligner's raw times; `KARAOKEY_CTC_GUARD=0`
    skips the onset cross-check."""
    if not words or os.environ.get("KARAOKEY_REFINE", "1") != "1":
        return words
    if source.startswith("suno") and os.environ.get("KARAOKEY_SUNO_REFINE", "1") != "1":
        return words
    from .align import OnsetAlignParams, align_onsets, estimate_offset, onset_novelty, shift_words

    words = [AlignedWord(w.word, w.start, w.end, w.confidence, w.line, w.syl_bounds) for w in words]
    if source == "mms-ctc":
        # CTC posteriors on singing are low in absolute terms: rank them against the song's own median
        med = float(np.median([w.confidence for w in words])) or 1e-3
        for w in words:
            w.confidence = float(min(1.0, 0.8 * w.confidence / med))
    flag_doubtful(words)
    try:
        feats = _features(audio, sr, f0, separated)
        env = onset_novelty(feats.onset if separated else 0.3 * feats.onset, f0.hz, f0.hop)
        good = [w for w in words if w.confidence >= 0.5]
        lag = estimate_offset(good or words, env, f0.hop)
        if abs(lag) >= 0.03:
            shift_words(words, lag, duration)
            log.info("%s timings shifted by %+.2f s to match the vocals", source or "aligner", lag)
            if steps is not None:
                steps.append(f"offset:{lag:+.2f}s")
        prm = OnsetAlignParams() if separated else MIX_ALIGN_PARAMS
        if source == "mms-ctc" and os.environ.get("KARAOKEY_CTC_GUARD", "1") == "1":
            ref = align_onsets(lyrics, lang, duration, f0.hop, f0.voiced, feats.onset, feats.energy_db, f0.hz, prm)
            n_bad = guard_with_onsets(words, ref, GUARD_TOL if separated else GUARD_TOL_MIX)
            if n_bad:
                log.info("%d of %d aligner words disagree with the vocal onsets; placed from the audio",
                         n_bad, len(words))
                if steps is not None:
                    steps.append(f"guard:{n_bad}")
        refined = align_onsets(lyrics, lang, duration, f0.hop, f0.voiced, feats.onset, feats.energy_db, f0.hz, prm,
                               anchors=words)
    except Exception as e:  # never lose the aligner's timings over a refinement problem
        log.warning("timing refinement failed: %s", e)
        return words
    if len(refined) != len(words):
        return words
    for r, w in zip(refined, words):
        # keep the aligner's confidence for words that stayed put; flagged words that moved get a modest one
        if r.unsung:
            r.confidence = 0.05
        else:
            r.confidence = w.confidence if abs(r.start - w.start) < 0.25 else min(0.6, max(w.confidence, 0.4))
    # a line the aligner itself doubted word by word, squeezed into a pause by the DP: not sung either
    by_line: dict[int, list[int]] = {}
    for i, w in enumerate(words):
        by_line.setdefault(w.line, []).append(i)
    for li, idx in by_line.items():
        if all(refined[i].unsung for i in idx) or not all(words[i].confidence < 0.35 for i in idx):
            continue
        a, b = refined[idx[0]].start, refined[idx[-1]].end
        nsyl = sum(syllable_count(refined[i].word, lang) for i in idx)
        sl = f0.frames(a, b)
        voiced = float(np.mean(f0.voiced[sl])) if b > a and len(f0.voiced[sl]) else 0.0
        if (b - a) / max(1, nsyl) < 0.1 or voiced < 0.3:
            for i in idx:
                refined[i].unsung = True
                refined[i].confidence = 0.05
    if steps is not None:
        steps.append("refine:onsets")
    return refined


def _song_dir(lib: Path, artist: str, title: str, audio_hash: str) -> Path:
    base = sanitize_filename(f"{artist} - {title}")
    for k in range(1, 100):
        name = base if k == 1 else f"{base} ({k})"
        d = lib / name
        if not d.exists():
            return d
        a = d / "analysis.json"
        try:
            if a.exists() and read_json(a).get("audioHash") == audio_hash:
                return d
        except Exception:
            pass
        if not any(d.iterdir()):
            return d
    raise ImportError_("too many songs with the same name")


def _trim_to_voiced(words: list[AlignedWord], f0: F0Track) -> None:
    """Pull word edges in when they carry long unvoiced stretches (pauses swallowed by the aligner)."""
    v = f0.voiced
    for w in words:
        sl = f0.frames(w.start, w.end)
        idx = np.where(v[sl])[0]
        if len(idx) == 0:
            continue
        first = w.start + idx[0] * f0.hop
        last = w.start + (idx[-1] + 1) * f0.hop
        if first - w.start > 0.15:
            w.start = first - 0.05
        if w.end - last > 0.15:
            w.end = last + 0.05
    fix_monotonic(words)


def _write_cover(song_dir: Path, src: Optional[Path], title: str, artist: str) -> Optional[str]:
    dest = song_dir / "cover.jpg"
    try:
        from PIL import Image

        if src and src.exists():
            with Image.open(src) as im:
                im.convert("RGB").save(dest, "JPEG", quality=90)
            return dest.name
        if dest.exists():
            return dest.name
        _placeholder_cover(dest, title, artist)
        return dest.name
    except Exception as e:
        log.warning("cover failed: %s", e)
        if src and src.exists():
            shutil.copyfile(src, dest)
            return dest.name
    return None


def _placeholder_cover(dest: Path, title: str, artist: str) -> None:
    from PIL import Image, ImageDraw, ImageFont

    size = 600
    y = np.linspace(0, 1, size)[:, None]
    x = np.linspace(0, 1, size)[None, :]
    bg = np.array([14, 11, 31], float)
    mag = np.array([255, 61, 139], float)
    cyan = np.array([61, 224, 255], float)
    t = np.clip(0.6 * x + 0.4 * y, 0, 1)[..., None]
    img = bg * (1 - 0.55 * t) + (mag * (1 - t) + cyan * t) * 0.55 * t
    im = Image.fromarray(np.clip(img, 0, 255).astype(np.uint8), "RGB")
    d = ImageDraw.Draw(im)
    try:
        font = ImageFont.load_default(size=44)
        small = ImageFont.load_default(size=30)
    except TypeError:  # Pillow < 10.1
        font = small = ImageFont.load_default()
    d.text((40, size - 170), title[:22], fill=(255, 255, 255), font=font)
    d.text((40, size - 100), artist[:30], fill=(255, 197, 61), font=small)
    im.save(dest, "JPEG", quality=90)


_AUDIO_EXTS = (".mp3", ".wav", ".flac", ".m4a", ".ogg")


def _cached_suno_audio(sdir: Path) -> Optional[Path]:
    from .audio import looks_like_audio

    for ext in _AUDIO_EXTS:
        p = sdir / f"audio{ext}"
        if not p.exists():
            continue
        if p.stat().st_size > 0 and looks_like_audio(p):
            return p
        log.warning("cached Suno audio %s is not valid audio; re-downloading", p.name)
        p.unlink(missing_ok=True)
    return None


def _download_suno_audio(client: Any, clip: Any, sdir: Path, progress=None) -> Path:
    """Download, then name the file after what Suno actually sent: WAV/FLAC are kept as-is (lossless),
    m4a/ogg are transcoded to MP3, MP3 stays MP3."""
    from .audio import sniff_ext

    tmp = sdir / "audio.download"
    client.download_audio(clip, tmp, progress)
    ext = sniff_ext(tmp) or ".mp3"
    if ext in (".m4a", ".ogg"):
        dest = sdir / "audio.mp3"
        tmp.replace(dest)
        _ensure_real_mp3(dest)
        return dest
    dest = sdir / f"audio{ext}"
    tmp.replace(dest)
    return dest


def _ensure_real_mp3(path: Path) -> None:
    """Suno's public media is m4a/opus; transcode to MP3 so players and #AUDIO agree. Never fatal."""
    import subprocess

    from .audio import _no_window, ffmpeg_candidates

    head = path.read_bytes()[:12]
    if head[4:8] != b"ftyp" and not head.startswith(b"OggS") and not head.startswith(b"RIFF"):
        return
    tmp = path.with_suffix(".src")
    path.replace(tmp)
    for exe in ffmpeg_candidates():
        r = subprocess.run([exe, "-nostdin", "-v", "error", "-y", "-i", str(tmp), "-vn", "-codec:a", "libmp3lame", "-q:a", "2", str(path)],
                           capture_output=True, **_no_window())
        if r.returncode == 0 and path.exists() and path.stat().st_size > 0:
            tmp.unlink(missing_ok=True)
            return
        log.warning("mp3 transcode with %s failed (%s): %s", exe, r.returncode, r.stderr.decode("utf-8", "replace")[-200:])
    path.unlink(missing_ok=True)
    tmp.replace(path)  # keep original container; ffmpeg/soundfile decode it later
