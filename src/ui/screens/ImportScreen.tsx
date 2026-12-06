import { useEffect, useRef, useState } from "react";
import type { AnalyzerStatus } from "../../platform/types";
import { platform } from "../deps";
import { useRouter } from "../../state/router";
import { useImports, STAGE_LABEL, type ImportJob } from "../../state/imports";
import { useLibraryStore } from "../../state/library";
import { toast } from "../../state/toasts";
import { Button, Card, ProgressBar, Tabs, Badge, Toggle } from "../components";
import { IconAlert, IconCheck, IconFolder, IconLink, IconSettings, IconSparkle, IconWave } from "../Icons";
import { SunoForm } from "./import/SunoForm";
import { FilesForm } from "./import/FilesForm";
import { explainImportError } from "./import/errors";
import { pickAudioPaths, stripExt, baseName } from "./import/sources";
import "./import.css";
import { ImportHealth } from "../diagnostics";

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
          <p className="lede">
            Paste Suno links (plus the MP3s you downloaded from Suno, if you have no token) or pick audio files. The AI analyzer finds the
            vocals, times every word and draws the melody, in about two minutes per song.
          </p>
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

      <ImportHealth />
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
          {tab === "suno" ? <SunoForm desktop={desktop} /> : <FilesForm desktop={desktop} />}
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

/** Analyzer `import` param `quality`: "fast" skips AI separation (full mix + Suno words / onset aligner, ~10 s).
 * Saved as the `importQuality` setting; the platform layer forwards it with each import. */
function useImportQuality(separationInstalled: boolean | undefined) {
  const [quality, setQuality] = useState<"fast" | "best" | null>(null);
  useEffect(() => {
    void platform.getSetting<"fast" | "best" | "">("importQuality", "").then((q) => setQuality(q || null));
  }, []);
  const effective = quality ?? (separationInstalled === false ? "fast" : "best");
  const set = (q: "fast" | "best") => {
    setQuality(q);
    void platform.setSetting("importQuality", q);
  };
  return [effective, set] as const;
}

function AnalyzerCard() {
  const [status, setStatus] = useState<AnalyzerStatus | null>(null);
  const features = (status as (AnalyzerStatus & { features?: { separation?: boolean } }) | null)?.features;
  const [quality, setQuality] = useImportQuality(status?.installed ? features?.separation : undefined);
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
      {status?.installed && (
        <Toggle
          label="Quick import (no AI separation, ~10 s)"
          checked={quality === "fast"}
          onChange={(v) => setQuality(v ? "fast" : "best")}
          hint={features?.separation === false ? "AI separation isn't installed, so imports are quick either way." : undefined}
        />
      )}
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
  const add = useImports((s) => s.add);
  const go = useRouter((s) => s.go);
  const desktop = platform.kind === "tauri";
  const retry = (j: ImportJob, audioPath?: string) =>
    add([{ label: audioPath && !j.req.sunoUrl ? stripExt(baseName(audioPath)) : j.label, req: audioPath ? { ...j.req, audioPath, audioFile: undefined } : j.req }]);
  const attach = async (j: ImportJob) => {
    try {
      const p = await pickAudioPaths(false);
      if (p[0]) retry(j, p[0]);
    } catch (e) {
      toast(String((e as Error)?.message ?? e), "error");
    }
  };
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
              {j.stage === "error" ? (
                <JobError job={j} desktop={desktop} onRetry={() => retry(j)} onAttach={() => attach(j)} onSettings={() => go({ name: "settings" })} />
              ) : (
                j.message && <small className="muted">{j.message}</small>
              )}
            </div>
          </li>
        ))}
      </ul>
    </Card>
  );
}

function JobError({
  job,
  desktop,
  onRetry,
  onAttach,
  onSettings,
}: {
  job: ImportJob;
  desktop: boolean;
  onRetry: () => void;
  onAttach: () => void;
  onSettings: () => void;
}) {
  const x = explainImportError(job.message, !!job.req.sunoUrl && !job.req.audioPath);
  return (
    <div className="job__fix">
      {x.title && <b>{x.title}</b>}
      {job.message && <small className="job__err">{job.message}</small>}
      <div className="job__actions">
        {x.attach && desktop && (
          <Button size="sm" variant="cyan" icon={<IconWave />} onClick={onAttach}>
            Attach downloaded MP3
          </Button>
        )}
        {x.settings && (
          <Button size="sm" icon={<IconSettings />} onClick={onSettings}>
            Suno token in Settings
          </Button>
        )}
        <Button size="sm" variant="ghost" onClick={onRetry}>
          Retry
        </Button>
      </div>
    </div>
  );
}
