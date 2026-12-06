/**
 * Shown on the Import screen: a banner when the analyzer reports a job as stuck (no progress for 5 minutes) with a
 * Cancel button, and, when any import failed, the diagnostics actions + self-test so the user can send a report.
 */
import { useEffect, useState } from "react";
import { Button, Card } from "../components";
import { IconAlert, IconCheck, IconClose } from "../Icons";
import { cancelJob, onAnalyzerHealth, type AnalyzerHealthEvent } from "../../platform/diagnostics";
import { useImports } from "../../state/imports";
import { DiagnosticsActions, SelfTestResults } from "./DiagnosticsCard";
import { useSelfTest } from "./useDiagnostics";
import { useT } from "../../i18n";
import "./diagnostics.css";

type Stuck = Extract<AnalyzerHealthEvent, { event: "stuck" }>;

export function ImportHealth() {
  const [stuck, setStuck] = useState<Record<string, Stuck>>({});
  const jobs = useImports((s) => s.jobs);
  const failed = jobs.filter((j) => j.stage === "error");
  const st = useSelfTest();
  const t = useT();

  useEffect(
    () =>
      onAnalyzerHealth((e) =>
        setStuck((s) => {
          if (e.event === "stuck") return { ...s, [e.jobId]: e };
          const { [e.jobId]: _gone, ...rest } = s;
          return rest;
        }),
      ),
    [],
  );

  // forget banners of jobs that finished
  const live = Object.values(stuck).filter((s) => {
    const j = jobs.find((x) => x.jobId === s.jobId);
    return !j || (j.stage !== "done" && j.stage !== "error");
  });

  if (!live.length && !failed.length) return null;
  return (
    <div className="diag__import" data-testid="import-health">
      {live.map((s) => {
        const job = jobs.find((x) => x.jobId === s.jobId);
        return (
          <Card key={s.jobId} className="diag__stuck">
            <IconAlert />
            <div className="grow">
              <b>{job ? t("diag.stuck", { label: job.label }) : t("diag.stuckAnon")}</b>
              <div className="muted">{s.message}</div>
            </div>
            <Button size="sm" variant="danger" icon={<IconClose />} onClick={() => void cancelJob(s.jobId)}>
              {t("common.cancel")}
            </Button>
          </Card>
        );
      })}
      {failed.length > 0 && (
        <Card className="diag__failed">
          <div className="row">
            <IconAlert />
            <b className="grow">
              {t("diag.importsFailed", { count: failed.length })} {t("diag.importsFailedHint")}
            </b>
          </div>
          <div className="row">
            <DiagnosticsActions compact />
            <Button size="sm" variant="cyan" icon={<IconCheck />} disabled={st.running} onClick={() => void st.run()}>
              {st.running ? t("diag.testing") : t("diag.runSelfTest")}
            </Button>
            {st.status && <span className="muted diag__status">{st.status}</span>}
          </div>
          {st.report && <SelfTestResults report={st.report} />}
        </Card>
      )}
    </div>
  );
}
