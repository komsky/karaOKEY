import { useEffect, useRef, useState } from "react";
import type { AnalyzerStatus, ImportRequest } from "../../platform/types";
import { platform } from "../deps";
import { useRouter } from "../../state/router";
import { useImports, STAGE_LABEL, type ImportJob } from "../../state/imports";
import { useLibraryStore } from "../../state/library";
import { useSettings } from "../../state/settings";
import { toast } from "../../state/toasts";
import { Button, Card, Field, ProgressBar, Tabs, Badge } from "../components";
import { IconAlert, IconCheck, IconFolder, IconImport, IconLink, IconSparkle, IconWave } from "../Icons";
import "./import.css";

type Lang = "auto" | "en" | "pl";

const LANGS = [
  { value: "auto" as const, label: "Auto" },
  { value: "en" as const, label: "English" },
  { value: "pl" as const, label: "Polski" },
];

const SUNO_RE = /(suno\.(com|ai)\/(song|s)\/[\w-]+)|^[0-9a-f]{8}-[0-9a-f-]{27,}$/i;

function baseName(p: string) {
  return p.split(/[\\/]/).pop()?.replace(/\.[^.]+$/, "") ?? p;
}

async function pickFiles(multiple: boolean, kind: "audio"): Promise<string[]> {
  const { open } = await import("@tauri-apps/plugin-dialog");
  const res = await open({
    multiple,
    directory: false,
    filters: kind === "audio" ? [{ name: "Audio", extensions: ["mp3", "wav", "flac", "ogg", "m4a", "opus"] }] : undefined,
  });
  if (!res) return [];
  return Array.isArray(res) ? res : [res];
}

export function ImportScreen() {
  const route = useRouter((s) => s.route);
  const initialTab = route.name === "import" && route.tab ? route.tab : "suno";
  const [tab, setTab] = useState<"suno" | "files">(initialTab);
  const desktop = platform.kind === "tauri";
  const jobs = useImports((s) => s.jobs);

  return (
    <div className="screen import">
      <div className="screen__head">
        <div className="screen__title">
          <span className="eyebrow eyebrow--p1">Add songs</span>
          <h1>Drop it in, sing it tonight</h1>
          <p className="lede">Paste Suno links or pick audio files. The AI analyzer finds the vocals, times every word and draws the melody, in about two minutes per song.</p>
        </div>
      </div>

      {!desktop && (
        <div className="import__web">
          <IconAlert />
          <div>
            <b>AI import needs the desktop app.</b> In the browser you can still sing the songs that are already in the library, or add existing UltraStar folders.
          </div>
        </div>
      )}

      <div className="import__grid">
        <Card className="import__form">
          <Tabs
            label="Import source"
            value={tab}
            onChange={setTab}
            size="lg"
            options={[
              { value: "suno", label: "From Suno", icon: <IconLink /> },
              { value: "files", label: "Audio files", icon: <IconWave /> },
            ]}
          />
          {tab === "suno" ? <SunoForm disabled={!desktop} /> : <FilesForm desktop={desktop} />}
        </Card>

        <div className="import__side">
          <AnalyzerCard />
          <Card className="import__other">
            <h3>Already have UltraStar charts?</h3>
            <p className="muted">Add a folder with song.txt files (USDB, UltraStar Play, Yass). They work right away, no AI needed.</p>
            <Button
              icon={<IconFolder />}
              onClick={async () => {
                try {
                  const n = await platform.addFolder();
                  if (n > 0) {
                    toast(`Added ${n} ${n === 1 ? "song" : "songs"}`, "ok");
                    await useLibraryStore.getState().refresh();
                  }
                } catch (e) {
                  toast(String((e as Error)?.message ?? e), "error");
                }
              }}
            >
              Add UltraStar folder
            </Button>
          </Card>
        </div>
      </div>

      {jobs.length > 0 && <JobList jobs={jobs} />}
    </div>
  );
}

function SunoForm({ disabled }: { disabled: boolean }) {
  const [urls, setUrls] = useState("");
  const [lang, setLang] = useState<Lang>("auto");
  const add = useImports((s) => s.add);
  const hasToken = useSettings((s) => !!s.sunoToken);
  const lines = urls
    .split(/\s+/)
    .map((l) => l.trim())
    .filter(Boolean);
  const valid = lines.filter((l) => SUNO_RE.test(l));
  const invalid = lines.length - valid.length;

  return (
    <div className="import__fields">
      <Field
        label="Suno links, one per line"
        multiline
        rows={5}
        placeholder={"https://suno.com/song/1a2b3c4d-...\nhttps://suno.com/song/5e6f7a8b-..."}
        value={urls}
        onChange={(e) => setUrls(e.target.value)}
        hint={
          <>
            {valid.length} {valid.length === 1 ? "song" : "songs"} found
            {invalid > 0 && <span className="warn-text"> · {invalid} line(s) don't look like Suno links</span>}
            {!hasToken && (
              <span className="warn-text">
                {" "}· Suno only gives the audio to signed-in users: paste your Suno token in Settings first (or import a
                downloaded MP3 under Audio files)
              </span>
            )}
          </>
        }
      />
      <div className="k-field">
        <span className="k-field__label">Language</span>
        <Tabs label="Language" value={lang} onChange={setLang} options={LANGS} size="sm" />
      </div>
      <div className="row">
        <Button
          variant="primary"
          size="lg"
          icon={<IconSparkle />}
          disabled={disabled || valid.length === 0}
          onClick={() => {
            add(valid.map((u) => ({ label: u.replace(/^https?:\/\/(www\.)?/, ""), req: { sunoUrl: u, language: lang } })));
            setUrls("");
          }}
        >
          Import {valid.length > 1 ? `${valid.length} songs` : "song"}
        </Button>
      </div>
    </div>
  );
}

function FilesForm({ desktop }: { desktop: boolean }) {
  const [paths, setPaths] = useState<string[]>([]);
  const [webFiles, setWebFiles] = useState<File[]>([]);
  const [vocals, setVocals] = useState<string>("");
  const [lyrics, setLyrics] = useState("");
  const [title, setTitle] = useState("");
  const [artist, setArtist] = useState("");
  const [lang, setLang] = useState<Lang>("auto");
  const add = useImports((s) => s.add);
  const fileInput = useRef<HTMLInputElement>(null);
  const count = desktop ? paths.length : webFiles.length;
  const single = count === 1;

  const choose = async () => {
    if (desktop) {
      try {
        const p = await pickFiles(true, "audio");
        if (p.length) setPaths(p);
      } catch (e) {
        toast(String((e as Error)?.message ?? e), "error");
      }
    } else fileInput.current?.click();
  };

  const start = () => {
    const base = { lyrics: single ? lyrics || undefined : undefined, language: lang } satisfies Partial<ImportRequest>;
    const reqs = desktop
      ? paths.map((p) => ({
          label: single && title ? title : baseName(p),
          req: {
            ...base,
            audioPath: p,
            vocalsPath: single && vocals ? vocals : undefined,
            title: single ? title || undefined : undefined,
            artist: single ? artist || undefined : undefined,
          } as ImportRequest,
        }))
      : webFiles.map((f) => ({
          label: single && title ? title : baseName(f.name),
          req: { ...base, audioFile: f, title: single ? title || undefined : undefined, artist: single ? artist || undefined : undefined } as ImportRequest,
        }));
    add(reqs);
    setPaths([]);
    setWebFiles([]);
    setVocals("");
    setLyrics("");
    setTitle("");
    setArtist("");
  };

  return (
    <div className="import__fields">
      <input
        ref={fileInput}
        type="file"
        accept="audio/*"
        multiple
        hidden
        onChange={(e) => setWebFiles(Array.from(e.target.files ?? []))}
      />
      <div className="import__pick">
        <Button size="lg" icon={<IconImport />} onClick={choose}>
          {count ? "Change audio files" : "Pick audio files"}
        </Button>
        <div className="import__picked">
          {count === 0 && <span className="muted">MP3, WAV, FLAC or OGG. Pick several to batch import.</span>}
          {(desktop ? paths.map(baseName) : webFiles.map((f) => f.name)).slice(0, 4).map((n) => (
            <Badge key={n} tone="p2">
              {n}
            </Badge>
          ))}
          {count > 4 && <span className="muted">+{count - 4} more</span>}
        </div>
      </div>
      {single && (
        <>
          <div className="import__two">
            <Field label="Title" value={title} placeholder="From the file" onChange={(e) => setTitle(e.target.value)} />
            <Field label="Artist" value={artist} placeholder="Optional" onChange={(e) => setArtist(e.target.value)} />
          </div>
          {desktop && (
            <div className="import__pick">
              <Button
                icon={<IconWave />}
                onClick={async () => {
                  const p = await pickFiles(false, "audio").catch(() => []);
                  if (p[0]) setVocals(p[0]);
                }}
              >
                {vocals ? "Change vocal stem" : "Add vocal stem (optional)"}
              </Button>
              <span className="muted">{vocals ? baseName(vocals) : "Suno's vocal stem skips the separation step and improves timing."}</span>
            </div>
          )}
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
      {count > 1 && <p className="muted">Batch mode: lyrics are transcribed from each song. For best timing, import songs one by one with their lyrics.</p>}
      <div className="k-field">
        <span className="k-field__label">Language</span>
        <Tabs label="Language" value={lang} onChange={setLang} options={LANGS} size="sm" />
      </div>
      <div className="row">
        <Button variant="primary" size="lg" icon={<IconSparkle />} disabled={!desktop || count === 0} onClick={start}>
          Import {count > 1 ? `${count} songs` : "song"}
        </Button>
      </div>
    </div>
  );
}

function AnalyzerCard() {
  const [status, setStatus] = useState<AnalyzerStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [log, setLog] = useState<string[]>([]);
  const logRef = useRef<HTMLPreElement>(null);
  const refresh = () =>
    platform
      .analyzerStatus()
      .then(setStatus)
      .catch((e) => setStatus({ installed: false, message: String((e as Error)?.message ?? e) }));
  useEffect(() => {
    void refresh();
  }, []);
  useEffect(() => {
    logRef.current?.scrollTo({ top: logRef.current.scrollHeight });
  }, [log]);

  const setup = async () => {
    setBusy(true);
    setLog([]);
    try {
      await platform.setupAnalyzer((line) => setLog((l) => [...l.slice(-400), line]));
      toast("AI analyzer is ready", "ok");
    } catch (e) {
      setLog((l) => [...l, "ERROR: " + String((e as Error)?.message ?? e)]);
      toast("Analyzer setup failed", "error");
    } finally {
      setBusy(false);
      void refresh();
    }
  };

  const desktop = platform.kind === "tauri";
  return (
    <Card className="analyzer" glow={status?.installed ? undefined : undefined}>
      <div className="row">
        <h3 className="grow">AI analyzer</h3>
        {status == null ? (
          <Badge>Checking</Badge>
        ) : status.installed ? (
          <Badge tone="ok">Ready{status.device ? ` · ${status.device.toUpperCase()}` : ""}</Badge>
        ) : (
          <Badge tone="amber">Not set up</Badge>
        )}
      </div>
      <p className="muted">
        {status?.installed
          ? "Vocal separation, word timing and pitch run locally on this computer."
          : desktop
            ? "One-time setup downloads Python and the AI models (a few GB). Runs locally, no account needed."
            : "Available in the desktop app."}
      </p>
      {status?.message && !status.installed && <p className="analyzer__msg">{status.message}</p>}
      {desktop && (
        <Button variant={status?.installed ? "secondary" : "gold"} icon={busy ? undefined : <IconSparkle />} disabled={busy} onClick={setup}>
          {busy ? "Setting up..." : status?.installed ? "Repair / update analyzer" : "Set up AI analyzer"}
        </Button>
      )}
      {busy && <ProgressBar value={0} indeterminate tone="gold" label="Analyzer setup" />}
      {log.length > 0 && (
        <pre className="analyzer__log" ref={logRef} tabIndex={0} aria-label="Setup log">
          {log.join("\n")}
        </pre>
      )}
    </Card>
  );
}

function JobList({ jobs }: { jobs: ImportJob[] }) {
  const clear = useImports((s) => s.clearFinished);
  const finished = jobs.some((j) => j.stage === "done" || j.stage === "error");
  return (
    <Card className="jobs">
      <div className="row">
        <h3 className="grow">Import queue</h3>
        {finished && (
          <Button size="sm" variant="ghost" onClick={clear}>
            Clear finished
          </Button>
        )}
      </div>
      <ul className="jobs__list">
        {jobs.map((j) => (
          <li key={j.key} className={`job job--${j.stage}`}>
            <span className="job__icon">{j.stage === "done" ? <IconCheck /> : j.stage === "error" ? <IconAlert /> : <IconWave />}</span>
            <div className="job__main">
              <div className="row">
                <b className="job__label grow">{j.label}</b>
                <span className="job__stage">{STAGE_LABEL[j.stage]}</span>
                <span className="job__pct">{j.stage === "queued" ? "" : `${Math.round(j.progress * 100)}%`}</span>
              </div>
              <ProgressBar
                value={j.progress}
                tone={j.stage === "done" ? "ok" : j.stage === "error" ? "danger" : "p2"}
                label={`${j.label} progress`}
              />
              {j.message && <small className={j.stage === "error" ? "job__err" : "muted"}>{j.message}</small>}
            </div>
          </li>
        ))}
      </ul>
    </Card>
  );
}
