import { Button, Card } from "../components";
import { IconBack, IconMic } from "../Icons";
import { useRouter } from "../../state/router";
import { MicCheckPanel, MicPicker } from "../mic/MicPanels";
import "../mic/mic.css";
import { useT } from "../../i18n";

/** Standalone mic check: pick the default mic, see the level and the live note. */
export function MicCheckScreen() {
  const back = useRouter((s) => s.back);
  const t = useT();
  return (
    <div className="screen miccheck">
      <div className="screen__head">
        <div className="screen__title">
          <span className="eyebrow">{t("wiz.stepPitch")}</span>
          <h1>{t("wiz.pitchTitle")}</h1>
          <p className="lede">{t("wiz.pitchLede")}</p>
        </div>
        <Button size="lg" variant="ghost" icon={<IconBack />} onClick={back}>
          {t("common.done")}
        </Button>
      </div>
      <Card className="miccheck__card">
        <MicPicker />
        <small className="k-field__hint miccheck__hint">
          <IconMic /> {t("mic.defaultHint")}
        </small>
        <hr className="miccheck__sep" />
        <MicCheckPanel compact />
      </Card>
    </div>
  );
}
