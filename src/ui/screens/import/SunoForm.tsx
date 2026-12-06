import { useCallback, useMemo, useState } from "react";
import type { ImportRequest, SunoClipInfo } from "../../../platform/types";
import { useImports } from "../../../state/imports";
import { useSettings } from "../../../state/settings";
import { useRouter } from "../../../state/router";
import { Button, Field, Select, Tabs } from "../../components";
import { IconAlert, IconCheck, IconClose, IconSparkle, IconWave } from "../../Icons";
import { DropZone } from "./DropZone";
import { fmtDuration, matchFiles, type Match } from "./match";
import { addSrcs, parseLinks, stripExt, sunoIdOf, useAudioDetails, useSunoInfo, type AudioSrc } from "./sources";
import "./import-pairs.css";

export type Lang = "auto" | "en" | "pl";
export const LANGS = [
  { value: "auto" as const, label: "Auto" },
  { value: "en" as const, label: "English" },
  { value: "pl" as const, label: "Polski" },
];

export interface LinkRow {
  url: string;
  id: string;
  info?: SunoClipInfo;
  loading: boolean;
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

const REASON: Record<Match["reason"], string> = {
  id: "matched by song id",
  title: "matched by title",
  "title+duration": "title and length match",
  duration: "length matches",
  only: "the only file",
};

export function SunoForm({ desktop }: { desktop: boolean }) {
  const [text, setText] = useState("");
  const [files, setFiles] = useState<AudioSrc[]>([]);
  const [override, setOverride] = useState<Record<string, string>>({});
  const [lang, setLang] = useState<Lang>("auto");
  const add = useImports((s) => s.add);
  const hasToken = useSettings((s) => !!s.sunoToken);
  const go = useRouter((s) => s.go);
  const setFilesCb = useCallback((fn: (s: AudioSrc[]) => AudioSrc[]) => setFiles(fn), []);
  useAudioDetails(files, setFilesCb);

  const { valid, invalid } = parseLinks(text);
  const info = useSunoInfo(valid);
  const rows: LinkRow[] = valid.map((url) => {
    const id = sunoIdOf(url) ?? url;
    const i = info[id];
    return { url, id, info: typeof i === "object" ? i : undefined, loading: i === "loading" };
  });
  const assigned = useMemo(() => assignFiles(rows, files, override), [JSON.stringify(rows), files, override]); // eslint-disable-line react-hooks/exhaustive-deps
  const usedFiles = new Set([...assigned.values()].map((a) => a.file?.key).filter(Boolean));
  const unmatched = files.filter((f) => !usedFiles.has(f.key));
  const ready = rows.filter((r) => assigned.get(r.id)?.file || hasToken);
  const blocked = rows.length - ready.length;

  const start = () => {
    add(
      ready.map((r) => {
        const f = assigned.get(r.id)?.file;
        const req: ImportRequest = { sunoUrl: r.url, language: lang };
        if (f?.path) req.audioPath = f.path;
        if (f?.file) req.audioFile = f.file;
        return { label: r.info?.title || (f ? stripExt(f.fileName) : r.url.replace(/^https?:\/\/(www\.)?/, "")), req };
      }),
    );
    const done = new Set(ready.map((r) => r.url));
    setText(rows.filter((r) => !done.has(r.url)).map((r) => r.url).join("\n"));
    setFiles(unmatched);
    setOverride({});
  };

  return (
    <div className="import__fields">
      <Field
        label="Suno links, one per line"
        multiline
        rows={rows.length > 2 ? 4 : 3}
        placeholder={"https://suno.com/song/1a2b3c4d-...\nhttps://suno.com/song/5e6f7a8b-..."}
        value={text}
        onChange={(e) => setText(e.target.value)}
        hint={
          <>
            {valid.length} {valid.length === 1 ? "song" : "songs"} found
            {invalid > 0 && <span className="warn-text"> · {invalid} line(s) don't look like Suno links</span>}
          </>
        }
      />

      <DropZone desktop={desktop} onAdd={(s) => setFiles((p) => addSrcs(p, s))} label={files.length ? "Add more MP3s" : "Attach downloaded MP3s"} compact>
        <b>{hasToken ? "Already downloaded them? Attach the files" : "No Suno token? Attach the songs you downloaded from Suno"}</b> (Download
        &gt; MP3 or WAV, usually in your Downloads folder). They're matched to the links by title and length; lyrics, title and cover
        still come from Suno.
      </DropZone>

      {rows.length > 0 && (
        <ul className="pairs" aria-label="Songs to import">
          {rows.map((r) => (
            <PairRow
              key={r.id}
              row={r}
              a={assigned.get(r.id) ?? {}}
              files={files}
              hasToken={hasToken}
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
          <span className="muted">{rows.length ? "Not matched to a link:" : "Attached:"}</span>
          {unmatched.map((f) => (
            <span key={f.key} className="pairs__chip">
              {f.fileName}
              {f.durationSec ? <span className="muted"> · {fmtDuration(f.durationSec)}</span> : null}
              <button type="button" aria-label={`Remove ${f.fileName}`} onClick={() => setFiles((p) => p.filter((x) => x.key !== f.key))}>
                <IconClose />
              </button>
            </span>
          ))}
          {rows.length > 0 && <span className="muted">Pick its song in the list above, or paste its Suno link.</span>}
        </div>
      )}

      <div className="k-field">
        <span className="k-field__label">Language</span>
        <Tabs label="Language" value={lang} onChange={setLang} options={LANGS} size="sm" />
      </div>
      <div className="row pairs__go">
        <Button variant="primary" size="lg" icon={<IconSparkle />} disabled={!desktop || ready.length === 0} onClick={start}>
          Import {ready.length > 1 ? `${ready.length} songs` : "song"}
        </Button>
        {blocked > 0 && (
          <span className="warn-text">
            {blocked} {blocked === 1 ? "link needs" : "links need"} your Suno token or the downloaded MP3
            {!hasToken && (
              <>
                {" "}·{" "}
                <button type="button" className="linkbtn" onClick={() => go({ name: "settings" })}>
                  add a token in Settings
                </button>
              </>
            )}
          </span>
        )}
      </div>
    </div>
  );
}

function PairRow({
  row,
  a,
  files,
  hasToken,
  onPick,
}: {
  row: LinkRow;
  a: Assigned;
  files: AudioSrc[];
  hasToken: boolean;
  onPick: (v: string) => void;
}) {
  const i = row.info;
  const title = i?.title || (row.loading ? "Looking up the song..." : `suno.com/song/${row.id.slice(0, 8)}...`);
  const sub = [i?.artist, fmtDuration(i?.durationSec)].filter(Boolean).join(" · ");
  const f = a.file;
  const diff = f && i?.durationSec && f.durationSec ? Math.abs(f.durationSec - i.durationSec) : undefined;
  const value = a.manual ? (f ? f.key : MANUAL_NONE) : "auto";
  const autoLabel = !a.manual && f ? "Matched automatically" : hasToken ? "Auto: download from Suno" : "Auto: no matching file";
  const options = [
    { value: "auto", label: autoLabel },
    ...files.map((x) => ({ value: x.key, label: x.fileName })),
    { value: MANUAL_NONE, label: hasToken ? "Download it from Suno" : "No file" },
  ];
  const err = i?.error;

  return (
    <li className={`pair${f ? " pair--ok" : hasToken ? " pair--token" : " pair--blocked"}`}>
      <div className="pair__cover" aria-hidden="true">
        {i?.coverUrl ? <img src={i.coverUrl} alt="" loading="lazy" /> : <IconWave />}
      </div>
      <div className="pair__song">
        <b className="pair__title">{title}</b>
        <span className="muted">{sub || row.url.replace(/^https?:\/\/(www\.)?/, "")}</span>
        {err && <span className="warn-text pair__note">{err}</span>}
        {i && !err && i.hasLyrics === false && <span className="warn-text pair__note">No lyrics on Suno for this song: paste them under Audio files instead.</span>}
      </div>
      <div className="pair__audio">
        {f ? (
          <span className="pair__status pair__status--ok">
            <IconCheck />
            <span>
              <b>{f.fileName}</b>
              <small className="muted">
                {[fmtDuration(f.durationSec), a.manual ? "picked by you" : a.match ? REASON[a.match.reason] : ""].filter(Boolean).join(" · ")}
              </small>
              {diff !== undefined && diff > 3 && <small className="warn-text">Length differs from Suno by {Math.round(diff)} s: check it's the same song</small>}
            </span>
          </span>
        ) : hasToken ? (
          <span className="pair__status pair__status--token">
            <IconSparkle />
            <span>
              <b>Downloads with your Suno token</b>
              <small className="muted">Tokens expire about an hour after you copy them</small>
            </span>
          </span>
        ) : (
          <span className="pair__status pair__status--blocked" role="note">
            <IconAlert />
            <span>
              <b>Needs your Suno token or the downloaded MP3</b>
              <small className="muted">Attach the file above or add a token in Settings</small>
            </span>
          </span>
        )}
        {files.length > 0 && <Select label={`Audio for ${i?.title || "this link"}`} hideLabel value={value} options={options} onChange={onPick} />}
      </div>
    </li>
  );
}

