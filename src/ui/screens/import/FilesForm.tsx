import { useCallback, useMemo, useState } from "react";
import type { ImportRequest } from "../../../platform/types";
import { useImports } from "../../../state/imports";
import { toast } from "../../../state/toasts";
import { Button, Field, Tabs } from "../../components";
import { IconAlert, IconCheck, IconClose, IconSparkle, IconWave } from "../../Icons";
import { DropZone } from "./DropZone";
import { fmtDuration, matchFiles, titleSimilarity } from "./match";
import { LANGS, type Lang } from "./SunoForm";
import { addSrcs, baseName, parseLinks, pickAudioPaths, stripExt, sunoIdOf, SUNO_RE, useAudioDetails, useSunoInfo, type AudioSrc, type InfoState } from "./sources";
import "./import-pairs.css";

export function FilesForm({ desktop }: { desktop: boolean }) {
  const [files, setFiles] = useState<AudioSrc[]>([]);
  /** link typed/pasted into one file's box ("" = cleared on purpose) */
  const [manual, setManual] = useState<Record<string, string>>({});
  /** links pasted in bulk, matched to files by title + length */
  const [pool, setPool] = useState<string[]>([]);
  const [vocals, setVocals] = useState("");
  const [lyrics, setLyrics] = useState("");
  const [title, setTitle] = useState("");
  const [artist, setArtist] = useState("");
  const [lang, setLang] = useState<Lang>("auto");
  const add = useImports((s) => s.add);
  const setFilesCb = useCallback((fn: (s: AudioSrc[]) => AudioSrc[]) => setFiles(fn), []);
  useAudioDetails(files, setFilesCb);

  const manualLinks = Object.values(manual).filter((l) => SUNO_RE.test(l.trim()));
  const info = useSunoInfo([...pool, ...manualLinks]);
  const infoOf = (link: string): InfoState => info[sunoIdOf(link) ?? ""];

  const auto = useMemo(() => {
    const usedIds = new Set(manualLinks.map((l) => sunoIdOf(l)));
    const links = pool.filter((l) => !usedIds.has(sunoIdOf(l)));
    const free = files.filter((f) => manual[f.key] === undefined);
    const m = matchFiles(
      links.map((l) => {
        const i = infoOf(l);
        return { key: l, id: sunoIdOf(l), title: typeof i === "object" ? i.title : undefined, durationSec: typeof i === "object" ? i.durationSec : undefined };
      }),
      free.map((f) => ({ key: f.key, name: f.fileName, title: f.tagTitle, durationSec: f.durationSec })),
    );
    const byFile = new Map<string, string>();
    for (const [link, match] of m) byFile.set(match.fileKey, link);
    return byFile;
  }, [pool, files, manual, info]); // eslint-disable-line react-hooks/exhaustive-deps

  const linkOf = (f: AudioSrc) => (manual[f.key] !== undefined ? manual[f.key].trim() : auto.get(f.key) ?? "");
  const count = files.length;
  const single = count === 1;
  const singleLink = single && SUNO_RE.test(linkOf(files[0]));
  const hasLink = (f: AudioSrc) => SUNO_RE.test(linkOf(f));
  // the analyzer needs lyrics: from Suno (link) or pasted (single file only)
  const importable = single ? (singleLink || lyrics.trim() ? files : []) : files.filter(hasLink);
  const missing = count - importable.length;
  const usedPool = new Set([...auto.values()]);
  const leftover = pool.filter((l) => !usedPool.has(l) && !manualLinks.some((m) => sunoIdOf(m) === sunoIdOf(l)));

  const onLinkPaste = (key: string, text: string): boolean => {
    const { valid } = parseLinks(text);
    if (valid.length < 2) return false;
    setPool((p) => [...p, ...valid.filter((v) => !p.some((x) => sunoIdOf(x) === sunoIdOf(v)))]);
    setManual((m) => {
      const n = { ...m };
      delete n[key];
      return n;
    });
    toast(`${valid.length} Suno links: matching them to your files by title`, "info");
    return true;
  };

  const start = () => {
    const reqs = importable.map((f) => {
      const link = linkOf(f);
      const sunoUrl = SUNO_RE.test(link) ? link : undefined;
      const i = sunoUrl ? infoOf(sunoUrl) : undefined;
      const req: ImportRequest = { language: lang, sunoUrl };
      if (f.path) req.audioPath = f.path;
      if (f.file) req.audioFile = f.file;
      if (single && !sunoUrl) {
        req.lyrics = lyrics || undefined;
        req.title = title || undefined;
        req.artist = artist || undefined;
      }
      if (single && vocals) req.vocalsPath = vocals;
      const label = (typeof i === "object" && i.title) || (single && title) || stripExt(f.fileName);
      return { label, req };
    });
    add(reqs);
    const done = new Set(importable.map((f) => f.key));
    setFiles((all) => all.filter((f) => !done.has(f.key)));
    setManual({});
    setPool([]);
    setVocals("");
    setLyrics("");
    setTitle("");
    setArtist("");
  };

  return (
    <div className="import__fields">
      <DropZone desktop={desktop} onAdd={(s) => setFiles((p) => addSrcs(p, s))} label={count ? "Add more files" : "Pick audio files"}>
        {count === 0 ? (
          <>MP3, WAV, FLAC or OGG, or drop them here. Pick several to batch import.</>
        ) : (
          <>
            {count} {count === 1 ? "file" : "files"}. Got them from Suno? Add each song's link and the lyrics, title and cover come from
            Suno.
          </>
        )}
      </DropZone>

      {count > 0 && (
        <ul className="pairs pairs--files" aria-label="Audio files">
          {files.map((f) => {
            const link = linkOf(f);
            const i = link ? infoOf(link) : undefined;
            const fromPool = manual[f.key] === undefined && !!link;
            return (
              <li key={f.key} className="pair pair--file">
                <div className="pair__cover" aria-hidden="true">
                  {typeof i === "object" && i.coverUrl ? <img src={i.coverUrl} alt="" loading="lazy" /> : <IconWave />}
                </div>
                <div className="pair__song">
                  <b className="pair__title">{f.fileName}</b>
                  <span className="muted">{fmtDuration(f.durationSec) || (f.durationSec === undefined ? "reading..." : "")}</span>
                </div>
                <div className="pair__audio">
                  <input
                    className="k-input pair__link"
                    aria-label={`Suno link for ${f.fileName} (optional)`}
                    placeholder="Suno link (optional)"
                    value={link}
                    onChange={(e) => setManual((m) => ({ ...m, [f.key]: e.target.value }))}
                    onPaste={(e) => {
                      if (onLinkPaste(f.key, e.clipboardData.getData("text"))) e.preventDefault();
                    }}
                  />
                  <LinkStatus link={link} info={i} file={f} fromPool={fromPool} batch={count > 1} />
                </div>
                <button type="button" className="pair__remove" aria-label={`Remove ${f.fileName}`} onClick={() => setFiles((p) => p.filter((x) => x.key !== f.key))}>
                  <IconClose />
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {count > 1 && (
        <p className="muted pairs__tip">
          Tip: paste all the Suno links into any link box at once; each goes to the file with the matching title and length.
          {leftover.length > 0 && <span className="warn-text"> {leftover.length} pasted link(s) matched no file.</span>}
        </p>
      )}

      {single && !singleLink && (
        <>
          <div className="import__two">
            <Field label="Title" value={title} placeholder="From the file" onChange={(e) => setTitle(e.target.value)} />
            <Field label="Artist" value={artist} placeholder="Optional" onChange={(e) => setArtist(e.target.value)} />
          </div>
          <Field
            label="Lyrics (paste from Suno, [Verse] / [Chorus] tags are fine)"
            multiline
            rows={6}
            value={lyrics}
            onChange={(e) => setLyrics(e.target.value)}
            placeholder={"[Verse 1]\nFirst line of the song..."}
          />
        </>
      )}
      {single && singleLink && <p className="muted">Title, artist, lyrics, cover and style come from Suno; the audio from your file.</p>}
      {single && desktop && (
        <div className="import__pick">
          <Button
            icon={<IconWave />}
            onClick={async () => {
              const p = await pickAudioPaths(false).catch(() => []);
              if (p[0]) setVocals(p[0]);
            }}
          >
            {vocals ? "Change vocal stem" : "Add vocal stem (optional)"}
          </Button>
          <span className="muted">{vocals ? baseName(vocals) : "Suno's vocal stem skips the separation step and improves timing."}</span>
        </div>
      )}

      <div className="k-field">
        <span className="k-field__label">Language</span>
        <Tabs label="Language" value={lang} onChange={setLang} options={LANGS} size="sm" />
      </div>
      <div className="row pairs__go">
        <Button variant="primary" size="lg" icon={<IconSparkle />} disabled={!desktop || importable.length === 0} onClick={start}>
          Import {importable.length > 1 ? `${importable.length} songs` : "song"}
        </Button>
        {count > 0 && missing > 0 && (
          <span className="warn-text">
            {single
              ? "Add the song's Suno link or paste its lyrics"
              : `${missing} ${missing === 1 ? "file needs its" : "files need their"} Suno link (or import ${missing === 1 ? "it" : "them"} one by one with lyrics)`}
          </span>
        )}
      </div>
    </div>
  );
}

function LinkStatus({ link, info, file, fromPool, batch }: { link: string; info: InfoState; file: AudioSrc; fromPool: boolean; batch: boolean }) {
  if (!link)
    return batch ? (
      <small className="warn-text pair__hint">
        <IconAlert /> Needs its Suno link: the lyrics come from there
      </small>
    ) : (
      <small className="muted pair__hint">Optional: lyrics, title and cover then come from Suno</small>
    );
  if (!SUNO_RE.test(link))
    return (
      <small className="warn-text pair__hint">
        <IconAlert /> Not a Suno song link
      </small>
    );
  if (info === "loading" || info === undefined) return <small className="muted pair__hint">Looking up the song on Suno...</small>;
  if (info.error)
    return (
      <small className="warn-text pair__hint">
        <IconAlert /> {info.error}
      </small>
    );
  const sim = info.title ? Math.max(titleSimilarity(info.title, file.fileName), file.tagTitle ? titleSimilarity(info.title, file.tagTitle) : 0) : 0;
  const diff = info.durationSec && file.durationSec ? Math.abs(info.durationSec - file.durationSec) : undefined;
  const ok = sim >= 0.55 || (diff !== undefined && diff <= 1.5);
  const what = [info.title, info.artist, fmtDuration(info.durationSec)].filter(Boolean).join(" · ");
  return ok && (diff === undefined || diff <= 3) ? (
    <small className="ok-text pair__hint">
      <IconCheck /> {what}
      {fromPool ? " · matched" : ""}
    </small>
  ) : (
    <small className="warn-text pair__hint">
      <IconAlert /> Suno says "{what}"{diff !== undefined && diff > 3 ? `, ${Math.round(diff)} s different` : ""}: is it the same song?
    </small>
  );
}
