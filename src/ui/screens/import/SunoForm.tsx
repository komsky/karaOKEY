import { useCallback, useMemo, useState } from "react";
import type { ImportRequest, SunoClipInfo } from "../../../platform/types";
import { importedSunoIds, isActive, useImports } from "../../../state/imports";
import { useLibraryStore } from "../../../state/library";
import { toast } from "../../../state/toasts";
import { sunoSongUrl } from "../../../platform/suno";
import { useSettings } from "../../../state/settings";
import { useRouter } from "../../../state/router";
import { Button, Field, Select, Tabs, Toggle } from "../../components";
import { IconAlert, IconCheck, IconClose, IconLink, IconSparkle, IconWave } from "../../Icons";
import { DropZone } from "./DropZone";
import { fmtDuration, matchFiles, type Match } from "./match";
import {
  addSrcs,
  parseLinks,
  stripExt,
  sunoIdOf,
  useAudioDetails,
  useSunoCollections,
  useSunoInfo,
  type AudioSrc,
  type CollectionLink,
  type CollectionState,
  type InfoState,
} from "./sources";
import "./import-pairs.css";
import { t, useT, type MsgKey } from "../../../i18n";

export type Lang = "auto" | "en" | "pl";
export const LANGS = [
  { value: "auto" as const, get label() { return t("lang.auto"); } },
  { value: "en" as const, label: "English" },
  { value: "pl" as const, label: "Polski" },
];

export interface LinkRow {
  url: string;
  id: string;
  info?: SunoClipInfo;
  loading: boolean;
  /** playlist / profile the song came from */
  from?: string;
}

export interface Assigned {
  file?: AudioSrc;
  match?: Match;
  manual?: boolean;
}

const MANUAL_NONE = "none";

/** Manual picks first, then the fuzzy matcher over what is left. */
export function assignFiles(rows: LinkRow[], files: AudioSrc[], override: Record<string, string>): Map<string, Assigned> {
  const out = new Map<string, Assigned>();
  const byKey = new Map(files.map((f) => [f.key, f]));
  const manualUsed = new Set<string>();
  for (const r of rows) {
    const o = override[r.id];
    if (o === undefined) continue;
    const f = o === MANUAL_NONE ? undefined : byKey.get(o);
    if (f) manualUsed.add(f.key);
    out.set(r.id, { file: f, manual: true });
  }
  const autoRows = rows.filter((r) => !out.has(r.id));
  const autoFiles = files.filter((f) => !manualUsed.has(f.key));
  const auto = matchFiles(
    autoRows.map((r) => ({ key: r.id, id: r.id, title: r.info?.title, durationSec: r.info?.durationSec })),
    autoFiles.map((f) => ({ key: f.key, name: f.fileName, title: f.tagTitle, durationSec: f.durationSec })),
  );
  for (const r of autoRows) {
    const m = auto.get(r.id);
    out.set(r.id, { file: m ? byKey.get(m.fileKey) : undefined, match: m });
  }
  return out;
}

const REASON: Record<Match["reason"], MsgKey> = {
  id: "suno.reasonId",
  title: "suno.reasonTitle",
  "title+duration": "suno.reasonTitleDur",
  duration: "suno.reasonDur",
  only: "suno.reasonOnly",
};

export function SunoForm({ desktop, canImport = desktop }: { desktop: boolean; canImport?: boolean }) {
  const [text, setText] = useState("");
  const t = useT();
  const [files, setFiles] = useState<AudioSrc[]>([]);
  const [override, setOverride] = useState<Record<string, string>>({});
  const [lang, setLang] = useState<Lang>("auto");
  const [unchecked, setUnchecked] = useState<Set<string>>(new Set());
  const [skipExisting, setSkipExisting] = useState(true);
  const add = useImports((s) => s.add);
  const jobs = useImports((s) => s.jobs);
  const librarySongs = useLibraryStore((s) => s.songs);
  const hasToken = useSettings((s) => !!s.sunoToken);
  const go = useRouter((s) => s.go);
  const setFilesCb = useCallback((fn: (s: AudioSrc[]) => AudioSrc[]) => setFiles(fn), []);
  useAudioDetails(files, setFilesCb);

  const { valid, invalid, collections } = parseLinks(text);
  const info = useSunoInfo(valid);
  const colls = useSunoCollections(collections);
  const rows = buildRows(valid, info, collections, colls);
  const assigned = useMemo(() => assignFiles(rows, files, override), [JSON.stringify(rows), files, override]); // eslint-disable-line react-hooks/exhaustive-deps
  const usedFiles = new Set([...assigned.values()].map((a) => a.file?.key).filter(Boolean));
  const unmatched = files.filter((f) => !usedFiles.has(f.key));

  const have = useMemo(() => {
    const ids = importedSunoIds(jobs);
    for (const s of librarySongs ?? []) if (s.meta?.sunoId) ids.add(s.meta.sunoId.toLowerCase());
    return ids;
  }, [jobs, librarySongs]);
  const queuedIds = useMemo(() => new Set(jobs.filter((j) => isActive(j) && j.sunoId).map((j) => j.sunoId!)), [jobs]);
  const rowState = (r: LinkRow): RowState => (queuedIds.has(r.id) ? "queued" : have.has(r.id) ? "library" : "new");
  const isSelected = (r: LinkRow) => {
    const st = rowState(r);
    return st !== "queued" && !(st === "library" && skipExisting) && !unchecked.has(r.id);
  };
  const selectable = rows.filter((r) => rowState(r) === "new" || (rowState(r) === "library" && !skipExisting));
  const selected = rows.filter(isSelected);
  const inLibrary = rows.filter((r) => rowState(r) === "library").length;
  const ready = selected.filter((r) => assigned.get(r.id)?.file || hasToken);
  const blocked = selected.length - ready.length;
  const setChecked = (ids: string[], on: boolean) =>
    setUnchecked((u) => {
      const n = new Set(u);
      for (const id of ids) on ? n.delete(id) : n.add(id);
      return n;
    });

  const start = () => {
    const res = add(
      ready.map((r) => {
        const f = assigned.get(r.id)?.file;
        const req: ImportRequest = { sunoUrl: r.url, language: lang };
        if (f?.path) req.audioPath = f.path;
        if (f?.file) req.audioFile = f.file;
        return { label: r.info?.title || (f ? stripExt(f.fileName) : r.url.replace(/^https?:\/\/(www\.)?/, "")), req, cover: r.info?.coverUrl };
      }),
      { skipExisting },
    );
    if (res.added) toast(t("suno.queuedToast", { songs: t("common.songs", { count: res.added }) }), "ok");
    if (res.inLibrary + res.queued) toast(t("suno.skippedToast", { count: res.inLibrary + res.queued }), "info");
    // keep only what still needs something (selected songs without a token or a file), as plain song links
    const done = new Set(ready.map((r) => r.id));
    setText(selected.filter((r) => !done.has(r.id)).map((r) => r.url).join("\n"));
    setFiles(unmatched);
    setOverride({});
    setUnchecked(new Set());
  };

  const collList = collections.map((l) => ({ link: l, state: colls[l.url] }));

  return (
    <div className="import__fields">
      <Field
        label={t("suno.links")}
        multiline
        rows={rows.length > 2 ? 4 : 3}
        placeholder={"https://suno.com/song/1a2b3c4d-...\nhttps://suno.com/playlist/5e6f7a8b-...\nhttps://suno.com/@artist"}
        value={text}
        onChange={(e) => setText(e.target.value)}
        hint={
          <>
            {t("suno.found", { songs: t("common.songs", { count: rows.length }) })}
            {invalid > 0 && <span className="warn-text"> · {t("suno.invalid", { count: invalid })}</span>}
          </>
        }
      />

      {collList.length > 0 && (
        <ul className="colls" aria-label={t("suno.lists")}>
          {collList.map(({ link, state }) => (
            <CollectionCard key={link.url} link={link} state={state} />
          ))}
        </ul>
      )}

      <DropZone desktop={desktop} onAdd={(s) => setFiles((p) => addSrcs(p, s))} label={files.length ? t("suno.addMore") : t("suno.attach")} compact>
        <b>{hasToken ? t("suno.dropHasToken") : t("suno.dropNoToken")}</b> {t("suno.dropBody")}
      </DropZone>

      {rows.length > 1 && (
        <div className="pairs__bar">
          <span className="pairs__count" aria-live="polite">
            {t("suno.selected", { count: selected.length, total: rows.length })}
          </span>
          <Button size="sm" variant="ghost" disabled={selectable.every(isSelected)} onClick={() => setChecked(selectable.map((r) => r.id), true)}>
            {t("suno.selectAll")}
          </Button>
          <Button size="sm" variant="ghost" disabled={selected.length === 0} onClick={() => setChecked(selectable.map((r) => r.id), false)}>
            {t("suno.selectNone")}
          </Button>
          <span className="grow" />
          <Toggle
            label={t("suno.skipExisting")}
            checked={skipExisting}
            onChange={setSkipExisting}
            hint={inLibrary > 0 ? t("suno.skipExistingHint", { count: inLibrary }) : undefined}
          />
          {hasToken && <small className="k-field__hint pairs__hint">{t("suno.tokenExpiry")}</small>}
        </div>
      )}

      {rows.length > 0 && (
        <ul className="pairs" aria-label={t("suno.toImport")}>
          {rows.map((r) => (
            <PairRow
              key={r.id}
              row={r}
              a={assigned.get(r.id) ?? {}}
              files={files}
              hasToken={hasToken}
              state={rowState(r)}
              checked={isSelected(r)}
              lockedOut={rowState(r) === "queued" || (rowState(r) === "library" && skipExisting)}
              onCheck={rows.length > 1 ? (on) => setChecked([r.id], on) : undefined}
              onPick={(v) =>
                setOverride((o) => {
                  const n = { ...o };
                  if (v === "auto") delete n[r.id];
                  else n[r.id] = v;
                  return n;
                })
              }
            />
          ))}
        </ul>
      )}

      {unmatched.length > 0 && (
        <div className="pairs__unmatched">
          <span className="muted">{rows.length ? t("suno.notMatched") : t("suno.attached")}</span>
          {unmatched.map((f) => (
            <span key={f.key} className="pairs__chip">
              {f.fileName}
              {f.durationSec ? <span className="muted"> · {fmtDuration(f.durationSec)}</span> : null}
              <button type="button" aria-label={t("suno.removeFile", { name: f.fileName })} onClick={() => setFiles((p) => p.filter((x) => x.key !== f.key))}>
                <IconClose />
              </button>
            </span>
          ))}
          {rows.length > 0 && <span className="muted">{t("suno.pickHint")}</span>}
        </div>
      )}

      <div className="k-field">
        <span className="k-field__label">{t("suno.language")}</span>
        <Tabs label={t("suno.language")} value={lang} onChange={setLang} options={LANGS} size="sm" />
      </div>
      <div className="row pairs__go">
        <Button variant="primary" size="lg" icon={<IconSparkle />} disabled={!canImport || ready.length === 0} onClick={start}>
          {ready.length > 1 ? t("suno.importN", { songs: t("common.songs", { count: ready.length }) }) : t("suno.import1")}
        </Button>
        {blocked > 0 && (
          <span className="warn-text">
            {t("suno.blocked", { count: blocked })}
            {!hasToken && (
              <>
                {" "}·{" "}
                <button type="button" className="linkbtn" onClick={() => go({ name: "settings" })}>
                  {t("suno.addToken")}
                </button>
              </>
            )}
          </span>
        )}
      </div>
    </div>
  );
}

type RowState = "new" | "library" | "queued";

/** Song rows: pasted song links first, then each playlist / profile's songs; one row per Suno id. */
export function buildRows(
  songUrls: string[],
  info: Record<string, InfoState>,
  collections: CollectionLink[],
  colls: Record<string, CollectionState>,
): LinkRow[] {
  const out: LinkRow[] = [];
  const seen = new Set<string>();
  for (const url of songUrls) {
    const id = sunoIdOf(url) ?? url;
    if (seen.has(id)) continue;
    seen.add(id);
    const i = info[id];
    out.push({ url, id, info: typeof i === "object" ? i : undefined, loading: i === "loading" });
  }
  for (const l of collections) {
    const c = colls[l.url];
    if (!c || c === "loading") continue;
    for (const clip of c.clips) {
      const id = clip.id?.toLowerCase();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push({ url: sunoSongUrl(id), id, info: clip, loading: false, from: c.title || l.id });
    }
  }
  return out;
}

function CollectionCard({ link, state }: { link: CollectionLink; state?: CollectionState }) {
  const t = useT();
  const c = state && state !== "loading" ? state : undefined;
  const kind = link.kind === "playlist" ? t("suno.kindPlaylist") : t("suno.kindProfile");
  const title = c?.title || (link.kind === "profile" ? `@${link.id}` : `${link.id.slice(0, 8)}...`);
  return (
    <li className={`coll${c?.error ? " coll--error" : ""}`}>
      <div className="pair__cover" aria-hidden="true">
        {c?.coverUrl ? <img src={c.coverUrl} alt="" loading="lazy" /> : <IconLink />}
      </div>
      <div className="pair__song">
        <span className="coll__kind">{kind}</span>
        <b className="pair__title">{title}</b>
        {!c ? (
          <span className="muted">{t("suno.collLoading")}</span>
        ) : c.error ? (
          <span className="warn-text pair__note">{c.error}</span>
        ) : (
          <span className="muted">
            {[c.artist && c.artist !== c.title ? c.artist : "", c.clips.length ? t("common.songs", { count: c.clips.length }) : t("suno.collEmpty")].filter(Boolean).join(" · ")}
            {c.truncated && <span className="warn-text"> · {t("suno.collTruncated", { count: c.clips.length })}</span>}
          </span>
        )}
      </div>
    </li>
  );
}

function PairRow({
  row,
  a,
  files,
  hasToken,
  onPick,
  state = "new",
  checked = true,
  lockedOut = false,
  onCheck,
}: {
  row: LinkRow;
  a: Assigned;
  files: AudioSrc[];
  hasToken: boolean;
  onPick: (v: string) => void;
  state?: RowState;
  checked?: boolean;
  /** already in the queue, or in the library while "skip existing" is on */
  lockedOut?: boolean;
  /** absent for a single link: no checkbox */
  onCheck?: (on: boolean) => void;
}) {
  const t = useT();
  const i = row.info;
  const title = i?.title || (row.loading ? t("suno.lookingUp") : `suno.com/song/${row.id.slice(0, 8)}...`);
  const sub = [i?.artist, fmtDuration(i?.durationSec), row.from ? t("suno.fromList", { title: row.from }) : ""].filter(Boolean).join(" · ");
  const f = a.file;
  const diff = f && i?.durationSec && f.durationSec ? Math.abs(f.durationSec - i.durationSec) : undefined;
  const value = a.manual ? (f ? f.key : MANUAL_NONE) : "auto";
  const autoLabel = !a.manual && f ? t("suno.autoMatched") : hasToken ? t("suno.autoDownload") : t("suno.autoNone");
  const options = [
    { value: "auto", label: autoLabel },
    ...files.map((x) => ({ value: x.key, label: x.fileName })),
    { value: MANUAL_NONE, label: hasToken ? t("suno.downloadIt") : t("suno.noFile") },
  ];
  const err = i?.error;

  return (
    <li
      className={`pair${onCheck ? " pair--pick" : ""}${!checked ? " pair--off" : f ? " pair--ok" : hasToken ? " pair--token" : " pair--blocked"}`}
    >
      {onCheck && (
        <button
          type="button"
          role="checkbox"
          aria-checked={checked}
          aria-label={t("suno.pick", { title: i?.title || row.url })}
          className={`pair__check${checked ? " is-on" : ""}`}
          disabled={lockedOut}
          onClick={() => onCheck(!checked)}
        >
          {checked && <IconCheck />}
        </button>
      )}
      <div className="pair__cover" aria-hidden="true">
        {i?.coverUrl ? <img src={i.coverUrl} alt="" loading="lazy" /> : <IconWave />}
      </div>
      <div className="pair__song">
        <b className="pair__title">
          {title}
          {state === "library" && <span className="pair__tag pair__tag--ok">{t("suno.inLibrary")}</span>}
          {state === "queued" && <span className="pair__tag">{t("suno.inQueue")}</span>}
        </b>
        <span className="muted">{sub || row.url.replace(/^https?:\/\/(www\.)?/, "")}</span>
        {err && <span className="warn-text pair__note">{err}</span>}
        {i && !err && i.hasLyrics === false && <span className="warn-text pair__note">{t("suno.noLyrics")}</span>}
      </div>
      <div className="pair__audio">
        {f ? (
          <span className="pair__status pair__status--ok">
            <IconCheck />
            <span>
              <b>{f.fileName}</b>
              <small className="muted">
                {[fmtDuration(f.durationSec), a.manual ? t("suno.pickedByYou") : a.match ? t(REASON[a.match.reason]) : ""].filter(Boolean).join(" · ")}
              </small>
              {diff !== undefined && diff > 3 && <small className="warn-text">{t("suno.lengthDiff", { s: Math.round(diff) })}</small>}
            </span>
          </span>
        ) : hasToken ? (
          <span className="pair__status pair__status--token">
            <IconSparkle />
            <span>
              <b>{t("suno.withToken")}</b>
              {/* a list repeats this on every row: the list shows it once under the bar instead */}
              {!onCheck && <small className="muted">{t("suno.tokenExpiry")}</small>}
            </span>
          </span>
        ) : (
          <span className="pair__status pair__status--blocked" role="note">
            <IconAlert />
            <span>
              <b>{t("ierr.noToken")}</b>
              <small className="muted">{t("suno.blockedHint")}</small>
            </span>
          </span>
        )}
        {files.length > 0 && <Select label={t("suno.audioFor", { title: i?.title || t("suno.thisLink") })} hideLabel value={value} options={options} onChange={onPick} />}
      </div>
    </li>
  );
}

