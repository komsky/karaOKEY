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
import { useT } from "../../i18n";

export function ImportScreen() {
  const route = useRouter((s) => s.route);
  const initialTab = route.name === "import" && route.tab ? route.tab : "suno";
  const [tab, setTab] = useState<"suno" | "files">(initialTab);
  const desktop = platform.kind === "tauri";
  const jobs = useImports((s) => s.jobs);
  const t = useT();

  return (
    <div className="screen import">
      <div className="screen__head">
        <div className="screen__title">
          <span className="eyebrow eyebrow--p1">{t("nav.import")}</span>
          <h1>{t("imp.title")}</h1>
          <p className="lede">{t("imp.lede")}</p>
        </div>
      </div>

      {!desktop && (
        <div className="import__web">
          <IconAlert />
          <div>
            <b>{t("imp.webTitle")}</b> {t("imp.webBody")}
          </div>
        </div>
      )}

      <ImportHealth />
      <div className="import__grid">
        <Card className="import__form">
          <Tabs
            label={t("imp.source")}
            value={tab}
            onChange={setTab}
            size="lg"
            options={[
              { value: "suno", label: t("imp.fromSuno"), icon: <IconLink /> },
              { value: "files", label: t("imp.audioFiles"), icon: <IconWave /> },
            ]}
          />
          {tab === "suno" ? <SunoForm desktop={desktop} /> : <FilesForm desktop={desktop} />}
        </Card>

        <div className="import__side">
          <AnalyzerCard />
          <Card className="import__other">
            <h3>{t("imp.usTitle")}</h3>
            <p className="muted">{t("imp.usBody")}</p>
            <Button
              icon={<IconFolder />}
              onClick={async () => {
                try {
                  const n = await platform.addFolder();
                  if (n > 0) {
                    toast(t("imp.added", { songs: t("common.songs", { count: n }) }), "ok");
                    await useLibraryStore.getState().refresh();
                  }
                } catch (e) {
                  toast(String((e as Error)?.message ?? e), "error");
                }
              }}
            >
              {t("imp.addFolder")}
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
  const t = useT();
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
      toast(t("an.readyToast"), "ok");
    } catch (e) {
      setLog((l) => [...l, "ERROR: " + String((e as Error)?.message ?? e)]);
      toast(t("an.failedToast"), "error");
    } finally {
      setBusy(false);
      void refresh();
    }
  };

  const desktop = platform.kind === "tauri";
  return (
    <Card className="analyzer" glow={status?.installed ? undefined : undefined}>
      <div className="row">
        <h3 className="grow">{t("an.title")}</h3>
        {status == null ? (
          <Badge>{t("an.checking")}</Badge>
        ) : status.installed ? (
          <Badge tone="ok">{t("status.ready")}{status.device ? ` · ${status.device.toUpperCase()}` : ""}</Badge>
        ) : (
          <Badge tone="amber">{t("an.notSetUp")}</Badge>
        )}
      </div>
      <p className="muted">
        {status?.installed
          ? t("an.installed")
          : desktop
            ? t("an.setupInfo")
            : t("an.desktopOnly")}
      </p>
      {status?.message && !status.installed && <p className="analyzer__msg">{status.message}</p>}
      {status?.installed && (
        <Toggle
          label={t("an.quick")}
          checked={quality === "fast"}
          onChange={(v) => setQuality(v ? "fast" : "best")}
          hint={features?.separation === false ? t("an.quickNoSep") : undefined}
        />
      )}
      {desktop && (
        <Button variant={status?.installed ? "secondary" : "gold"} icon={busy ? undefined : <IconSparkle />} disabled={busy} onClick={setup}>
          {busy ? t("an.settingUp") : status?.installed ? t("an.repair") : t("an.setup")}
        </Button>
      )}
      {busy && <ProgressBar value={0} indeterminate tone="gold" label={t("an.setupLabel")} />}
      {log.length > 0 && (
        <pre className="analyzer__log" ref={logRef} tabIndex={0} aria-label={t("an.log")}>
          {log.join("\n")}
        </pre>
      )}
    </Card>
  );
}

function JobList({ jobs }: { jobs: ImportJob[] }) {
  const clear = useImports((s) => s.clearFinished);
  const t = useT();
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
        <h3 className="grow">{t("imp.queue")}</h3>
        {finished && (
          <Button size="sm" variant="ghost" onClick={clear}>
            {t("imp.clearFinished")}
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
                label={t("imp.progress", { label: j.label })}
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
  const t = useT();
  const x = explainImportError(job.message, !!job.req.sunoUrl && !job.req.audioPath);
  return (
    <div className="job__fix">
      {x.title && <b>{x.title}</b>}
      {job.message && <small className="job__err">{job.message}</small>}
      <div className="job__actions">
        {x.attach && desktop && (
          <Button size="sm" variant="cyan" icon={<IconWave />} onClick={onAttach}>
            {t("imp.attachMp3")}
          </Button>
        )}
        {x.settings && (
          <Button size="sm" icon={<IconSettings />} onClick={onSettings}>
            {t("imp.tokenInSettings")}
          </Button>
        )}
        <Button size="sm" variant="ghost" onClick={onRetry}>
          {t("common.retry")}
        </Button>
      </div>
    </div>
  );
}
