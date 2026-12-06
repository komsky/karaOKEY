import { useEffect } from "react";
import { useSettings } from "../../state/settings";
import { Button, Select, Tabs } from "../components";
import { useMics, micOptions, CHANNEL_OPTIONS } from "../hooks";
import { useMicStream } from "./useMicStream";
import { MicMeter } from "./MicMeter";
import { PitchMonitor } from "./PitchMonitor";
import "./mic.css";

/** Default mic + channel picker (saved in settings = default for every player). */
export function MicPicker() {
  const s = useSettings();
  const { mics, refresh } = useMics();
  useEffect(() => {
    void refresh(true); // ask permission so device names show up
  }, [refresh]);
  return (
    <div className="mic-picker">
      <div className="mic-picker__select">
        <Select
          label="Microphone"
          value={s.micDeviceId ?? "default"}
          options={micOptions(mics)}
          onChange={(v) => s.set("micDeviceId", v === "default" ? undefined : v)}
        />
      </div>
      <div className="k-field">
        <span className="k-field__label">Channel</span>
        <Tabs label="Input channel" value={String(s.micChannel)} onChange={(v) => s.set("micChannel", Number(v))} options={CHANNEL_OPTIONS} />
      </div>
      <Button variant="ghost" onClick={() => void refresh(true)}>
        Refresh
      </Button>
    </div>
  );
}

/** Live pitch display + level for the default mic (wizard step 3 and the Mic check screen). */
export function MicCheckPanel({ compact }: { compact?: boolean }) {
  const micDeviceId = useSettings((s) => s.micDeviceId);
  const micChannel = useSettings((s) => s.micChannel);
  const stream = useMicStream(micDeviceId, micChannel);
  return (
    <div className="mic-check">
      <PitchMonitor stream={stream} compact={compact} />
      <MicMeter stream={stream} compact />
    </div>
  );
}
