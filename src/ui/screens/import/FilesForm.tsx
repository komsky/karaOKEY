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
import { useT } from "../../../i18n";

export function FilesForm({ desktop }: { desktop: boolean }) {
  const [files, setFiles] = useState<AudioSrc[]>([]);
  const t = useT();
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
    toast(t("files.pastedLinks", { n: valid.length }), "info");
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
      <DropZone desktop={desktop} onAdd={(s) => setFiles((p) => addSrcs(p, s))} label={count ? t("files.addMore") : t("files.pick")}>
        {count === 0 ? (
          <>{t("files.formats")}</>
        ) : (
          <>{t("files.count", { count })}</>
        )}
      </DropZone>

      {count > 0 && (
        <ul className="pairs pairs--files" aria-label={t("imp.audioFiles")}>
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
                  <span className="muted">{fmtDuration(f.durationSec) || (f.durationSec === undefined ? t("files.reading") : "")}</span>
                </div>
                <div className="pair__audio">
                  <input
                    className="k-input pair__link"
                    aria-label={t("files.linkFor", { name: f.fileName })}
                    placeholder={t("files.linkPlaceholder")}
                    value={link}
                    onChange={(e) => setManual((m) => ({ ...m, [f.key]: e.target.value }))}
                    onPaste={(e) => {
                      if (onLinkPaste(f.key, e.clipboardData.getData("text"))) e.preventDefault();
                    }}
                  />
                  <LinkStatus link={link} info={i} file={f} fromPool={fromPool} batch={count > 1} />
                </div>
                <button type="button" className="pair__remove" aria-label={t("suno.removeFile", { name: f.fileName })} onClick={() => setFiles((p) => p.filter((x) => x.key !== f.key))}>
                  <IconClose />
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {count > 1 && (
        <p className="muted pairs__tip">
          {t("files.tip")}
          {leftover.length > 0 && <span className="warn-text"> {t("files.leftover", { count: leftover.length })}</span>}
        </p>
      )}

      {single && !singleLink && (
        <>
          <div className="import__two">
            <Field label={t("files.title")} value={title} placeholder={t("files.fromFile")} onChange={(e) => setTitle(e.target.value)} />
            <Field label={t("files.artist")} value={artist} placeholder={t("files.optional")} onChange={(e) => setArtist(e.target.value)} />
          </div>
          <Field
            label={t("files.lyrics")}
            multiline
            rows={6}
            value={lyrics}
            onChange={(e) => setLyrics(e.target.value)}
            placeholder={t("files.lyricsPlaceholder")}
          />
        </>
      )}
      {single && singleLink && <p className="muted">{t("files.fromSuno")}</p>}
      {single && desktop && (
        <div className="import__pick">
          <Button
            icon={<IconWave />}
            onClick={async () => {
              const p = await pickAudioPaths(false).catch(() => []);
              if (p[0]) setVocals(p[0]);
            }}
          >
            {vocals ? t("files.changeStem") : t("files.addStem")}
          </Button>
          <span className="muted">{vocals ? baseName(vocals) : t("files.stemHint")}</span>
        </div>
      )}

      <div className="k-field">
        <span className="k-field__label">{t("suno.language")}</span>
        <Tabs label={t("suno.language")} value={lang} onChange={setLang} options={LANGS} size="sm" />
      </div>
      <div className="row pairs__go">
        <Button variant="primary" size="lg" icon={<IconSparkle />} disabled={!desktop || importable.length === 0} onClick={start}>
          {importable.length > 1 ? t("suno.importN", { songs: t("common.songs", { count: importable.length }) }) : t("suno.import1")}
        </Button>
        {count > 0 && missing > 0 && (
          <span className="warn-text">
            {single
              ? t("files.needOne")
              : t("files.needMany", { count: missing })}
          </span>
        )}
      </div>
    </div>
  );
}

function LinkStatus({ link, info, file, fromPool, batch }: { link: string; info: InfoState; file: AudioSrc; fromPool: boolean; batch: boolean }) {
  const t = useT();
  if (!link)
    return batch ? (
      <small className="warn-text pair__hint">
        <IconAlert /> {t("files.needsLink")}
      </small>
    ) : (
      <small className="muted pair__hint">{t("files.optionalLink")}</small>
    );
  if (!SUNO_RE.test(link))
    return (
      <small className="warn-text pair__hint">
        <IconAlert /> {t("files.notSuno")}
      </small>
    );
  if (info === "loading" || info === undefined) return <small className="muted pair__hint">{t("files.lookingUp")}</small>;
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
      {fromPool ? ` · ${t("files.matched")}` : ""}
    </small>
  ) : (
    <small className="warn-text pair__hint">
      <IconAlert /> {t("files.sunoSays", { what, diff: diff !== undefined && diff > 3 ? t("files.diffSec", { s: Math.round(diff) }) : "" })}
    </small>
  );
}
