import { useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useRouter } from "../../state/router";
import { Button, Modal, ProgressBar } from "../components";
import { IconSparkle } from "../Icons";
import { useT, fmtDate } from "../../i18n";
import { useUpdates } from "./store";
import {
  FIRST_CHECK_DELAY_MS,
  RECHECK_MS,
  formatBytes,
  isQuietRoute,
  parseChangelog,
  progressFraction,
  releaseNotesForApp,
  sectionsBetween,
  showUpdatePill,
  type ChangelogSection,
} from "./logic";
import "./updates.css";

/**
 * Update notifications, mounted once in App (non-immersive layout): background check 5 s after start
 * (then hourly), a small pill in the top bar, the download/install dialog and the one-time What's new.
 * Stays out of the way while singing, editing or running a party.
 */
export function UpdateHost() {
  const route = useRouter((s) => s.route.name);
  const loaded = useUpdates((s) => s.loaded);
  const autoCheck = useUpdates((s) => s.autoCheck);
  const info = useUpdates((s) => s.info);
  const dismissed = useUpdates((s) => s.dismissed);
  const dialogOpen = useUpdates((s) => s.dialogOpen);
  const whatsNew = useUpdates((s) => s.whatsNew);
  const quiet = isQuietRoute(route);

  useEffect(() => {
    void useUpdates.getState().init();
  }, []);

  // background check: never at startup itself, silent when offline
  useEffect(() => {
    if (!loaded || !autoCheck) return;
    const run = () => {
      const s = useUpdates.getState();
      if (Date.now() - s.lastChecked >= RECHECK_MS - 1000) void s.check(false);
    };
    const first = setTimeout(run, FIRST_CHECK_DELAY_MS);
    const every = setInterval(run, RECHECK_MS);
    return () => {
      clearTimeout(first);
      clearInterval(every);
    };
  }, [loaded, autoCheck]);

  const pill = showUpdatePill({ available: !!info?.available, version: info?.version, dismissed, route });
  return (
    <>
      {pill && info && <UpdatePill version={info.version} />}
      {dialogOpen && !quiet && <UpdateDialog />}
      {whatsNew && !quiet && <WhatsNew from={whatsNew.from} to={whatsNew.to} />}
    </>
  );
}

/** Rendered into the top bar's right-hand group when it exists (fixed corner otherwise). */
function UpdatePill({ version }: { version: string }) {
  const t = useT();
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  useEffect(() => {
    setSlot(document.querySelector<HTMLElement>(".topbar__right"));
  }, []);
  const pill = (
    <button
      type="button"
      className={slot ? "update-pill" : "update-pill update-pill--floating"}
      data-testid="update-pill"
      onClick={() => useUpdates.getState().openDialog()}
    >
      <span className="update-pill__dot" aria-hidden="true" />
      {t("upd.pill", { version })}
    </button>
  );
  return slot ? createPortal(pill, slot) : pill;
}

export function UpdateDialog() {
  const t = useT();
  const info = useUpdates((s) => s.info);
  const phase = useUpdates((s) => s.phase);
  const progress = useUpdates((s) => s.progress);
  const error = useUpdates((s) => s.downloadError);
  if (!info) return null;
  const later = () => useUpdates.getState().later();
  const frac = progressFraction(progress);
  const notes = releaseNotesForApp(info.notes);
  const published = info.publishedAt ? new Date(info.publishedAt) : null;
  return (
    <Modal open onClose={later} title={t("upd.title", { version: info.version })} className="update-dialog">
      <div className="update-dialog__body" data-testid="update-dialog">
        <p className="update-dialog__meta">
          {t("upd.meta", {
            current: info.currentVersion,
            date: published && !isNaN(published.getTime()) ? fmtDate(published, { dateStyle: "medium" }) : "-",
          })}
          {info.sizeBytes > 0 && <> · {t("upd.size", { size: formatBytes(info.sizeBytes) })}</>}
        </p>
        <h3 className="update-dialog__h">{t("upd.notes")}</h3>
        <div className="update-dialog__notes">{notes ? <Markdownish text={notes} /> : <p>{t("upd.noNotes")}</p>}</div>

        {phase === "downloading" && (
          <div className="update-dialog__progress">
            <ProgressBar value={frac ?? 0} indeterminate={frac == null} label={t("upd.downloading", { percent: Math.round((frac ?? 0) * 100) })} />
            <small>
              {frac != null
                ? t("upd.downloading", { percent: Math.round(frac * 100) })
                : t("upd.downloadingBytes", { size: formatBytes(progress?.received ?? 0) })}
            </small>
          </div>
        )}
        {(phase === "ready" || phase === "installing") && <p className="update-dialog__hint">{t("upd.installHint")}</p>}
        {phase === "error" && error && (
          <p className="update-dialog__error" role="alert">
            {t("upd.failed", { error })}
          </p>
        )}

        <div className="row update-dialog__actions">
          {phase === "ready" || phase === "installing" ? (
            <Button variant="gold" disabled={phase === "installing"} onClick={() => void useUpdates.getState().install()}>
              {phase === "installing" ? t("upd.installing") : t("upd.installNow")}
            </Button>
          ) : (
            <Button variant="gold" disabled={phase === "downloading"} onClick={() => void useUpdates.getState().download()}>
              {t("upd.download")}
            </Button>
          )}
          <Button variant="ghost" onClick={later}>
            {t("upd.later")}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

/** Headings, bullets and paragraphs from release notes / the changelog (no HTML is ever injected). */
function Markdownish({ text }: { text: string }) {
  const out: ReactNode[] = [];
  let list: string[] = [];
  const flush = () => {
    if (list.length) out.push(<ul key={`u${out.length}`}>{list.map((x, i) => <li key={i}>{inline(x)}</li>)}</ul>);
    list = [];
  };
  for (const line of text.split("\n")) {
    const b = /^\s*[-*]\s+(.*)$/.exec(line);
    if (b) {
      list.push(b[1]);
      continue;
    }
    flush();
    const h = /^#{1,6}\s+(.*)$/.exec(line);
    if (h) out.push(<h4 key={`h${out.length}`}>{inline(h[1])}</h4>);
    else if (line.trim() && !/^<!--.*-->$/.test(line.trim())) out.push(<p key={`p${out.length}`}>{inline(line)}</p>);
  }
  flush();
  return <>{out}</>;
}
const inline = (s: string) => s.replace(/\*\*|__|`/g, "").replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");

/** Shown once after an update: the changelog sections between the last run and this version. */
export function WhatsNew({ from, to }: { from: string; to: string }) {
  const t = useT();
  const [sections, setSections] = useState<ChangelogSection[] | null>(null);
  useEffect(() => {
    let live = true;
    import("../../../docs/CHANGELOG.md?raw")
      .then((m) => live && setSections(sectionsBetween(parseChangelog(m.default), from, to)))
      .catch(() => live && setSections([]));
    return () => {
      live = false;
    };
  }, [from, to]);
  const close = () => useUpdates.getState().closeWhatsNew();
  if (!sections) return null;
  return (
    <Modal open onClose={close} wide className="whats-new" title={t("upd.whatsNew")}>
      <div className="whats-new__body" data-testid="whats-new">
        <span className="eyebrow">
          <IconSparkle /> {t("wn.eyebrow", { version: to })}
        </span>
        <p className="lede">{t("wn.lede", { from })}</p>
        {sections.length === 0 && <p>{t("wn.empty")}</p>}
        {sections.map((s) => (
          <section key={s.version} className="whats-new__section">
            <h3>{s.version}</h3>
            <ul>
              {s.items.map((x, i) => (
                <li key={i}>{inline(x)}</li>
              ))}
            </ul>
          </section>
        ))}
        <div className="row whats-new__actions">
          <Button variant="gold" size="lg" onClick={close}>
            {t("wn.ok")}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
