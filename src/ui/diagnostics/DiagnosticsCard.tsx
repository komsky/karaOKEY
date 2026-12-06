/** Settings > Diagnostics: copy / save a redacted report, and the one-click self-test. */
import { Badge, Button, Card } from "../components";
import { IconAlert, IconCheck, IconFolder, IconSparkle, IconWave } from "../Icons";
import { diagnosticsAvailable, fmtMs, type SelfTestReport } from "../../platform/diagnostics";
import { useDiagnosticsActions, useSelfTest } from "./useDiagnostics";
import "./diagnostics.css";

export function SelfTestResults({ report }: { report: SelfTestReport }) {
  return (
    <ol className="diag__steps" data-testid="selftest-results">
      {report.steps.map((s) => (
        <li key={s.name} className={s.ok ? "is-ok" : s.skipped ? "is-skipped" : "is-failed"}>
          <span className="diag__step-icon">{s.ok ? <IconCheck /> : <IconAlert />}</span>
          <span className="diag__step-label">{s.label}</span>
          <span className="diag__step-ms">{s.skipped ? "skipped" : fmtMs(s.ms)}</span>
          {s.detail && <small className="diag__step-detail">{s.detail}</small>}
        </li>
      ))}
    </ol>
  );
}

export function DiagnosticsActions({ compact }: { compact?: boolean }) {
  const { busy, savedPath, copy, save } = useDiagnosticsActions();
  return (
    <div className="diag__actions">
      <div className="row">
        <Button size={compact ? "sm" : "md"} icon={<IconSparkle />} disabled={!!busy} onClick={() => void copy()}>
          {busy === "copy" ? "Collecting..." : "Copy diagnostics"}
        </Button>
        <Button size={compact ? "sm" : "md"} variant="ghost" icon={<IconFolder />} disabled={!!busy} onClick={() => void save()}>
          {busy === "save" ? "Saving..." : "Save diagnostics report"}
        </Button>
      </div>
      {savedPath && (
        <small className="k-field__hint diag__path">
          Saved to <code>{savedPath}</code>
        </small>
      )}
    </div>
  );
}

export function DiagnosticsCard() {
  const st = useSelfTest();
  return (
    <Card className="settings__card diag" data-testid="diagnostics-card">
      <h2 className="section-title">
        <IconWave /> Diagnostics
      </h2>
      <p className="muted">
        If an import fails, send the report to whoever helps you. It lists app and analyzer versions, the GPU, the last import and
        the analyzer log. Your Suno token, cookies and signed links are removed.
      </p>
      <DiagnosticsActions />
      <div className="diag__selftest">
        <div className="row">
          <h3 className="grow">Self-test</h3>
          {st.report && <Badge tone={st.report.ok ? "ok" : "danger"}>{st.report.ok ? "Passed" : "Failed"}</Badge>}
        </div>
        <p className="muted">
          Checks the import pipeline on this computer in under a minute: starts the analyzer, decodes a short MP3 and M4A, tracks pitch and
          imports a tiny test song. Nothing is downloaded.
        </p>
        <div className="row">
          <Button variant="cyan" icon={<IconCheck />} disabled={st.running || !diagnosticsAvailable} onClick={() => void st.run()}>
            {st.running ? "Testing..." : "Run self-test"}
          </Button>
          {st.status && <span className="muted diag__status">{st.status}</span>}
          {st.report?.totalMs != null && <span className="muted">{fmtMs(st.report.totalMs)} total</span>}
        </div>
        {!diagnosticsAvailable && <small className="k-field__hint">The self-test runs in the desktop app.</small>}
        {st.report && <SelfTestResults report={st.report} />}
      </div>
    </Card>
  );
}
