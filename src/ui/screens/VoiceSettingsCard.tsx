/** Settings: "Voice & effects" (mic monitor + effects, auto gain, auto delay with undo, smart guide). */
import { useState, useSyncExternalStore } from "react";
import { getAudioEngine } from "../deps";
import { getAudioPrefs, onAudioPrefs, setAudioPrefs, getAutoDelayRecord, setAutoDelayRecord, REVERB_PRESETS, MONITOR_WARN_MS, type ReverbPreset, type SmartGuideMode } from "../../audio";
import { useSettings } from "../../state/settings";
import { toast } from "../../state/toasts";
import { Badge, Button, Card, Slider, Tabs, Toggle } from "../components";
import { IconMic, IconWave } from "../Icons";
import { useT, type MsgKey } from "../../i18n";

const SMART: SmartGuideMode[] = ["auto", "on", "off"];

export function VoiceSettingsCard() {
  const t = useT();
  const s = useSettings();
  const prefs = useSyncExternalStore(onAudioPrefs, getAudioPrefs);
  const rec = useSyncExternalStore(onAudioPrefs, getAutoDelayRecord);
  const [measuring, setMeasuring] = useState(false);
  void s.micLatency; // re-render when the latency changes
  const eng = getAudioEngine();
  const lat = eng.monitorLatency(s.micDeviceId);

  const measure = async () => {
    setMeasuring(true);
    try {
      const ms = await eng.calibrateLatency(s.micDeviceId);
      if (ms != null) {
        s.setLatency(s.micDeviceId, Math.round(ms / 10) * 10);
        toast(t("set.calToast", { ms: Math.round(ms / 10) * 10 }), "ok");
      } else toast(t("set.calNoBeeps"), "error");
    } catch (e) {
      toast(t("set.calFailed", { error: String((e as Error)?.message ?? e) }), "error");
    } finally {
      setMeasuring(false);
    }
  };

  const undo = () => {
    if (!rec) return;
    s.setLatency(rec.deviceId === "default" ? undefined : rec.deviceId, rec.from);
    setAutoDelayRecord(null);
    toast(t("audio.undone", { ms: rec.from }), "ok");
  };

  return (
    <Card className="settings__card">
      <h2 className="section-title">
        <IconMic /> {t("audio.title")}
      </h2>
      <Slider
        label={t("audio.monitor")}
        value={Math.round(prefs.monitor * 100)}
        min={0}
        max={100}
        step={5}
        format={(v) => (v > 0 ? `${v}%` : t("audio.off"))}
        onChange={(v) => setAudioPrefs({ monitor: v / 100 })}
      />
      <small className="k-field__hint">{t("audio.monitorHint")}</small>
      <div className="row">
        <span className="grow">{t("audio.monitorDelay", { ms: lat.ms })}</span>
        <Badge tone={lat.ms > MONITOR_WARN_MS ? "amber" : "ok"}>{lat.measured ? t("audio.measured") : t("audio.estimated")}</Badge>
        <Button size="sm" variant="ghost" icon={<IconWave />} disabled={measuring} onClick={measure}>
          {measuring ? t("set.listening") : t("audio.measure")}
        </Button>
      </div>
      {prefs.monitor > 0 && lat.ms > MONITOR_WARN_MS && <p className="muted">{t("audio.monitorWarn", { ms: lat.ms })}</p>}
      <Toggle label={t("audio.echo")} hint={t("audio.echoHint")} checked={prefs.echo} onChange={(v) => setAudioPrefs({ echo: v })} />
      {prefs.echo && <Toggle label={t("audio.echoSync")} checked={prefs.echoSync} onChange={(v) => setAudioPrefs({ echoSync: v })} />}
      <div className="k-field">
        <span className="k-field__label">{t("audio.reverb")}</span>
        <Tabs<ReverbPreset>
          label={t("audio.reverb")}
          size="sm"
          value={prefs.reverb}
          onChange={(v) => setAudioPrefs({ reverb: v })}
          options={REVERB_PRESETS.map((r) => ({ value: r, label: t(`audio.reverb.${r}` as MsgKey) }))}
        />
      </div>
      <Toggle label={t("audio.studio")} hint={t("audio.studioHint")} checked={prefs.studio} onChange={(v) => setAudioPrefs({ studio: v })} />
      <Toggle label={t("audio.fxInMix")} hint={t("audio.fxInMixHint")} checked={prefs.fxInMix} onChange={(v) => setAudioPrefs({ fxInMix: v })} />
      <small className="k-field__hint">{t("audio.fxNote")}</small>
      <Toggle label={t("audio.autoGain")} hint={t("audio.autoGainHint")} checked={prefs.autoGain} onChange={(v) => setAudioPrefs({ autoGain: v })} />
      <Toggle label={t("audio.autoDelay")} hint={t("audio.autoDelayHint")} checked={prefs.autoDelay} onChange={(v) => setAudioPrefs({ autoDelay: v })} />
      {rec && (
        <div className="row">
          <span className="grow muted">{t("audio.autoDelayLast", { from: rec.from, to: rec.to, song: rec.song ?? "" })}</span>
          <Button size="sm" variant="ghost" onClick={undo}>
            {t("audio.undo")}
          </Button>
        </div>
      )}
      <div className="k-field">
        <span className="k-field__label">{t("audio.smartGuide")}</span>
        <Tabs<SmartGuideMode>
          label={t("audio.smartGuide")}
          size="sm"
          value={prefs.smartGuide}
          onChange={(v) => setAudioPrefs({ smartGuide: v })}
          options={SMART.map((m) => ({ value: m, label: t(`audio.smart.${m}` as MsgKey) }))}
        />
        <small className="k-field__hint">{t("audio.smartGuideHint")}</small>
      </div>
    </Card>
  );
}
