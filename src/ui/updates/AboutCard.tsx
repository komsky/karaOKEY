import { Badge, Button, Card, Toggle } from "../components";
import { IconSparkle } from "../Icons";
import { useT, fmtDate } from "../../i18n";
import { useUpdates } from "./store";
import "./updates.css";

/** Settings › About: running version, manual check, auto-check toggle. */
export function AboutUpdatesCard() {
  const t = useT();
  const s = useUpdates();
  const status = s.checking
    ? t("upd.checking")
    : s.checkError
      ? t("upd.checkFailed")
      : s.info
        ? s.info.available
          ? t("upd.available", { version: s.info.version })
          : t("upd.upToDate")
        : null;
  return (
    <Card className="settings__card" data-testid="about-card">
      <h2 className="section-title">
        <IconSparkle /> {t("upd.about")}
      </h2>
      <div className="row">
        <Badge tone="p2">{t("upd.version", { version: s.currentVersion || "-" })}</Badge>
        {status && (
          <span className="about-card__status" role="status">
            {status}
          </span>
        )}
      </div>
      <div className="row">
        <Button disabled={s.checking} onClick={() => void s.check(true)}>
          {s.checking ? t("upd.checking") : t("upd.checkNow")}
        </Button>
        {s.info?.available && (
          <Button variant="gold" onClick={() => s.openDialog()}>
            {t("upd.see")}
          </Button>
        )}
      </div>
      {s.lastChecked > 0 && <small className="k-field__hint">{t("upd.lastChecked", { time: fmtDate(s.lastChecked, { timeStyle: "short" }) })}</small>}
      <Toggle label={t("upd.autoCheck")} hint={t("upd.autoCheckHint")} checked={s.autoCheck} onChange={(v) => s.setAutoCheck(v)} />
    </Card>
  );
}
