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
import { t as tr, useT, type MsgKey } from "../../i18n";
import "./diagnostics.css";

const TASK_LABEL: Record<string, MsgKey> = {
  pitch: "models.taskPitch",
  separation: "models.taskSeparation",
  align: "models.taskAlign",
  asr: "models.taskAsr",
};

export function ModelsCard() {
  const [models, setModels] = useState<ModelInfo[]>();
  const [dir, setDir] = useState("");
  const [loadError, setLoadError] = useState<string>();
  const [downloading, setDownloading] = useState<string[] | null>(null);
  const [progress, setProgress] = useState<Record<string, ModelDownloadState>>({});
  const [overall, setOverall] = useState(0);
  const jobRef = useRef<{ jobId?: string }>({});
  const t = useT();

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
      if (failed.length) toast(tr("models.failedSome", { names: failed.join(", ") }), "error", 6000);
      else toast(tr("models.ready"), "ok");
    } catch (e) {
      const msg = String((e as Error)?.message ?? e);
      toast(/cancel/i.test(msg) ? tr("models.paused") : tr("models.failed", { error: msg }), /cancel/i.test(msg) ? "ok" : "error", 6000);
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
          <IconSparkle /> {t("models.title")}
        </h2>
        {models && (
          <Badge tone={sum.missing.length ? "amber" : "ok"}>
            {t("models.installedCount", { installed: sum.installed, total: sum.total })}
          </Badge>
        )}
      </div>
      <p className="muted">
        {t("models.bodyPre")} <code>{dir || t("models.folder")}</code>
        {t("models.bodyPost")}
      </p>
      {loadError && (
        <div className="diag__error">
          <IconAlert /> {t("models.loadError", { error: loadError })}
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
                  <span className="muted">{TASK_LABEL[m.task] ? t(TASK_LABEL[m.task]) : m.task}</span>
                  {m.optional && <Badge tone="mute">{t("models.optional")}</Badge>}
                  <span className="grow" />
                  <span className="muted">{fmtBytes(m.sizeBytes ?? m.sizeMb * 1e6)}</span>
                  {m.installed ? (
                    <Badge tone="ok">
                      <IconCheck /> {t("models.installed")}
                    </Badge>
                  ) : !m.available ? (
                    <Badge tone="mute">{t("models.notInInstall")}</Badge>
                  ) : (
                    <Button size="sm" variant={m.error ? "danger" : "ghost"} icon={<IconDown />} disabled={!!downloading} onClick={() => void download([m.name])}>
                      {m.error ? t("common.retry") : m.partialBytes ? t("models.resume") : t("models.download")}
                    </Button>
                  )}
                </div>
                {active && (
                  <div className="diag__model-progress">
                    <ProgressBar value={p.total ? p.bytes / p.total : 0} tone="p2" label={t("models.downloadAria", { name: m.name })} />
                    <small className="muted">
                      {fmtBytes(p.bytes)} / {fmtBytes(p.total)}
                      {fmtSpeed(p.speed) && ` - ${fmtSpeed(p.speed)}`}
                      {fmtEta(p.eta) && ` - ${fmtEta(p.eta)}`}
                    </small>
                  </div>
                )}
                {!active && !m.installed && m.partialBytes ? (
                  <small className="muted">{t("models.soFar", { size: fmtBytes(m.partialBytes) })}</small>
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
          {downloading
            ? t("models.downloading", { pct: Math.round(overall * 100) })
            : sum.missing.length
              ? t("models.downloadAll", { size: fmtBytes(sum.missingBytes) })
              : t("models.allInstalled")}
        </Button>
        {downloading && (
          <Button variant="ghost" icon={<IconClose />} onClick={() => jobRef.current.jobId && void cancelJob(jobRef.current.jobId)}>
            {t("models.pause")}
          </Button>
        )}
        <Button variant="ghost" size="sm" disabled={!!downloading} onClick={() => void refresh()}>
          {t("models.refresh")}
        </Button>
      </div>
    </Card>
  );
}
