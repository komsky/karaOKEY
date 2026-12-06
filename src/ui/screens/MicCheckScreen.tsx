import { Button, Card } from "../components";
import { IconBack, IconMic } from "../Icons";
import { useRouter } from "../../state/router";
import { MicCheckPanel, MicPicker } from "../mic/MicPanels";
import "../mic/mic.css";

/** Standalone mic check: pick the default mic, see the level and the live note. */
export function MicCheckScreen() {
  const back = useRouter((s) => s.back);
  return (
    <div className="screen miccheck">
      <div className="screen__head">
        <div className="screen__title">
          <span className="eyebrow">Mic check</span>
          <h1>Sing me a note</h1>
          <p className="lede">Hum or sing and hold a note. The big letter is the note we hear; keep the needle in the green to score perfect.</p>
        </div>
        <Button size="lg" variant="ghost" icon={<IconBack />} onClick={back}>
          Done
        </Button>
      </div>
      <Card className="miccheck__card">
        <MicPicker />
        <small className="k-field__hint miccheck__hint">
          <IconMic /> This mic and channel are the default for every singer.
        </small>
        <hr className="miccheck__sep" />
        <MicCheckPanel compact />
      </Card>
    </div>
  );
}
