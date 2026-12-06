/** Settings > Diagnostics: copy / save a redacted report, and the one-click self-test. */
import { Badge, Button, Card } from "../components";
import { IconAlert, IconCheck, IconFolder, IconSparkle, IconWave } from "../Icons";
import { diagnosticsAvailable, fmtMs, type SelfTestReport } from "../../platform/diagnostics";
import { useDiagnosticsActions, useSelfTest } from "./useDiagnostics";
import { useT } from "../../i18n";
import "./diagnostics.css";

export function SelfTestResults({ report }: { report: SelfTestReport }) {
  const t = useT();
  return (
    <ol className="diag__steps" data-testid="selftest-results">
      {report.steps.map((s) => (
        <li key={s.name} className={s.ok ? "is-ok" : s.skipped ? "is-skipped" : "is-failed"}>
          <span className="diag__step-icon">{s.ok ? <IconCheck /> : <IconAlert />}</span>
          <span className="diag__step-label">{s.label}</span>
          <span className="diag__step-ms">{s.skipped ? t("diag.skipped") : fmtMs(s.ms)}</span>
          {s.detail && <small className="diag__step-detail">{s.detail}</small>}
        </li>
      ))}
    </ol>
  );
}

export function DiagnosticsActions({ compact }: { compact?: boolean }) {
  const { busy, savedPath, copy, save } = useDiagnosticsActions();
  const t = useT();
  return (
    <div className="diag__actions">
      <div className="row">
        <Button size={compact ? "sm" : "md"} icon={<IconSparkle />} disabled={!!busy} onClick={() => void copy()}>
          {busy === "copy" ? t("diag.collecting") : t("diag.copy")}
        </Button>
        <Button size={compact ? "sm" : "md"} variant="ghost" icon={<IconFolder />} disabled={!!busy} onClick={() => void save()}>
          {busy === "save" ? t("diag.saving") : t("diag.save")}
        </Button>
      </div>
      {savedPath && (
        <small className="k-field__hint diag__path">
          {t("diag.savedTo")} <code>{savedPath}</code>
        </small>
      )}
    </div>
  );
}

export function DiagnosticsCard() {
  const st = useSelfTest();
  const t = useT();
  return (
    <Card className="settings__card diag" data-testid="diagnostics-card">
      <h2 className="section-title">
        <IconWave /> {t("diag.title")}
      </h2>
      <p className="muted">{t("diag.body")}</p>
      <DiagnosticsActions />
      <div className="diag__selftest">
        <div className="row">
          <h3 className="grow">{t("diag.selfTest")}</h3>
          {st.report && <Badge tone={st.report.ok ? "ok" : "danger"}>{st.report.ok ? t("diag.passed") : t("diag.failed")}</Badge>}
        </div>
        <p className="muted">{t("diag.selfTestBody")}</p>
        <div className="row">
          <Button variant="cyan" icon={<IconCheck />} disabled={st.running || !diagnosticsAvailable} onClick={() => void st.run()}>
            {st.running ? t("diag.testing") : t("diag.runSelfTest")}
          </Button>
          {st.status && <span className="muted diag__status">{st.status}</span>}
          {st.report?.totalMs != null && <span className="muted">{t("diag.total", { time: fmtMs(st.report.totalMs) })}</span>}
        </div>
        {!diagnosticsAvailable && <small className="k-field__hint">{t("diag.desktopOnly")}</small>}
        {st.report && <SelfTestResults report={st.report} />}
      </div>
    </Card>
  );
}
