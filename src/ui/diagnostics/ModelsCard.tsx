/** Settings > AI models: what is installed, sizes, Download all, per-model retry, live bytes / speed / ETA. */
import { useCallback, useEffect, useRef, useState } from "react";
import { Badge, Button, Card, ProgressBar } from "../components";
import { IconAlert, IconCheck, IconClose, IconDown, IconSparkle } from "../Icons";
import {
  cancelJob,
  diagnosticsAvailable,
  downloadModels,
  explainModelError,
  fmtBytes,
  fmtEta,
  fmtSpeed,
  listModels,
  reduceDownload,
  summarizeModels,
  type ModelDownloadState,
  type ModelInfo,
} from "../../platform/diagnostics";
import { toast } from "../../state/toasts";
import "./diagnostics.css";

const TASK_LABEL: Record<string, string> = {
  pitch: "Pitch tracking",
  separation: "Vocal separation",
  align: "Lyric alignment",
};

export function ModelsCard() {
  const [models, setModels] = useState<ModelInfo[]>();
  const [dir, setDir] = useState("");
  const [loadError, setLoadError] = useState<string>();
  const [downloading, setDownloading] = useState<string[] | null>(null);
  const [progress, setProgress] = useState<Record<string, ModelDownloadState>>({});
  const [overall, setOverall] = useState(0);
  const jobRef = useRef<{ jobId?: string }>({});

  const refresh = useCallback(async () => {
    if (!diagnosticsAvailable) return;
    try {
      const r = await listModels();
      setModels(r.models);
      setDir(r.dir);
      setLoadError(undefined);
    } catch (e) {
      setLoadError(String((e as Error)?.message ?? e));
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const download = async (names?: string[]) => {
    const list = names ?? summarizeModels(models ?? []).missing.map((m) => m.name);
    if (!list.length) return;
    setDownloading(list);
    setProgress({});
    setOverall(0);
    try {
      const r = await downloadModels(names, (p) => {
        setOverall(p.progress);
        setProgress((s) => reduceDownload(s, p));
      }, jobRef.current);
      setModels(r.models);
      const failed = Object.keys(r.errors ?? {});
      if (failed.length) toast(`Download failed: ${failed.join(", ")} (see the Models card)`, "error", 6000);
      else toast("Models ready", "ok");
    } catch (e) {
      const msg = String((e as Error)?.message ?? e);
      toast(/cancel/i.test(msg) ? "Download paused; it resumes where it stopped" : `Download failed: ${msg}`, /cancel/i.test(msg) ? "ok" : "error", 6000);
      await refresh();
    } finally {
      setDownloading(null);
      jobRef.current = {};
    }
  };

  if (!diagnosticsAvailable) return null;
  const sum = summarizeModels(models ?? []);

  return (
    <Card className="settings__card diag" data-testid="models-card">
      <div className="row">
        <h2 className="section-title grow">
          <IconSparkle /> AI models
        </h2>
        {models && (
          <Badge tone={sum.missing.length ? "amber" : "ok"}>
            {sum.installed} / {sum.total} installed
          </Badge>
        )}
      </div>
      <p className="muted">
        Models download once, on first use, into <code>{dir || "the models folder"}</code>. Download them now to make the first import
        fast. Interrupted downloads resume where they stopped.
      </p>
      {loadError && (
        <div className="diag__error">
          <IconAlert /> Could not list models: {loadError}
        </div>
      )}
      {models && (
        <ul className="diag__models">
          {models.map((m) => {
            const p = progress[m.name];
            const active = downloading?.includes(m.name) && p && !m.installed;
            const hint = explainModelError(m);
            return (
              <li key={m.name} className={m.installed ? "is-ok" : m.error ? "is-failed" : ""}>
                <div className="diag__model-head">
                  <span className="diag__model-name">{m.name}</span>
                  <span className="muted">{TASK_LABEL[m.task] ?? m.task}</span>
                  <span className="grow" />
                  <span className="muted">{fmtBytes(m.sizeBytes ?? m.sizeMb * 1e6)}</span>
                  {m.installed ? (
                    <Badge tone="ok">
                      <IconCheck /> Installed
                    </Badge>
                  ) : !m.available ? (
                    <Badge tone="mute">Not in this install</Badge>
                  ) : (
                    <Button size="sm" variant={m.error ? "danger" : "ghost"} icon={<IconDown />} disabled={!!downloading} onClick={() => void download([m.name])}>
                      {m.error ? "Retry" : m.partialBytes ? "Resume" : "Download"}
                    </Button>
                  )}
                </div>
                {active && (
                  <div className="diag__model-progress">
                    <ProgressBar value={p.total ? p.bytes / p.total : 0} tone="p2" label={`${m.name} download`} />
                    <small className="muted">
                      {fmtBytes(p.bytes)} / {fmtBytes(p.total)}
                      {fmtSpeed(p.speed) && ` - ${fmtSpeed(p.speed)}`}
                      {fmtEta(p.eta) && ` - ${fmtEta(p.eta)}`}
                    </small>
                  </div>
                )}
                {!active && !m.installed && m.partialBytes ? (
                  <small className="muted">{fmtBytes(m.partialBytes)} downloaded so far</small>
                ) : null}
                {m.error && !active && (
                  <small className="diag__error">
                    {hint ?? m.error}
                    {hint && <span className="diag__error-raw">{m.error}</span>}
                  </small>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <div className="row">
        <Button variant="cyan" icon={<IconDown />} disabled={!!downloading || !sum.missing.length} onClick={() => void download()}>
          {downloading ? `Downloading ${Math.round(overall * 100)}%` : sum.missing.length ? `Download all (${fmtBytes(sum.missingBytes)})` : "All models installed"}
        </Button>
        {downloading && (
          <Button variant="ghost" icon={<IconClose />} onClick={() => jobRef.current.jobId && void cancelJob(jobRef.current.jobId)}>
            Pause
          </Button>
        )}
        <Button variant="ghost" size="sm" disabled={!!downloading} onClick={() => void refresh()}>
          Refresh
        </Button>
      </div>
    </Card>
  );
}
