import { useEffect, useState } from "react";
import { platform, getAudioEngine } from "../deps";
import { useSettings, DEFAULT_LATENCY_MS, UI_SCALES, type UiScale } from "../../state/settings";
import { useRouter } from "../../state/router";
import { useLibraryStore } from "../../state/library";
import { toast } from "../../state/toasts";
import { Button, Card, Field, Select, Slider, Tabs, Toggle, Badge, Avatar } from "../components";
import { IconFolder, IconMic, IconWave, IconExpand, IconLink, IconLibrary, IconSparkle, IconUsers, IconTrash, IconPlay, IconPause } from "../Icons";
import type { RecordingFile } from "../../platform/types";
import { useScores, useScoresLoaded, sortedSingers } from "../../state/scores";
import { PLAYER_COLORS } from "../../state/party";
import { fmtScore } from "../Scores";
import "../scores.css";
import { useMics, micOptions, DIFFICULTY_OPTIONS, CHANNEL_OPTIONS } from "../hooks";
import "./settings.css";
import { SettingsDiagnostics } from "../diagnostics";
import { VoiceSettingsCard } from "./VoiceSettingsCard";
import { AboutUpdatesCard } from "../updates";
import { SunoSignIn } from "../suno/SunoSignIn";
import { useT, fmtNumber, fmtDate, LANGUAGE_OPTIONS, type LangSetting } from "../../i18n";

export function SettingsScreen() {
  const s = useSettings();
  const t = useT();
  const { mics, refresh } = useMics();
  const [libDir, setLibDir] = useState<string>("");
  const [calibrating, setCalibrating] = useState(false);
  const [calResult, setCalResult] = useState<string | null>(null);
  const [showToken, setShowToken] = useState(false);
  const desktop = platform.kind === "tauri";
  const micId = s.micDeviceId ?? "default";
  const latency = s.latencyFor(s.micDeviceId);

  useEffect(() => {
    platform
      .libraryDir()
      .then(setLibDir)
      .catch(() => setLibDir(""));
  }, []);

  const calibrate = async () => {
    setCalibrating(true);
    setCalResult(null);
    try {
      const ms = await getAudioEngine().calibrateLatency(s.micDeviceId);
      if (ms == null) {
        setCalResult(t("set.calNoBeeps"));
      } else {
        const rounded = Math.round(ms / 10) * 10;
        s.setLatency(s.micDeviceId, rounded);
        setCalResult(t("set.calMeasured", { ms: Math.round(ms), saved: rounded }));
        toast(t("set.calToast", { ms: rounded }), "ok");
      }
    } catch (e) {
      setCalResult(t("set.calFailed", { error: String((e as Error)?.message ?? e) }));
    } finally {
      setCalibrating(false);
    }
  };

  return (
    <div className="screen settings">
      <div className="screen__head">
        <div className="screen__title">
          <span className="eyebrow">{t("nav.settings")}</span>
          <h1>{t("set.title")}</h1>
          <p className="lede">{t("set.lede")}</p>
        </div>
        <div className="row">
          <Button size="lg" icon={<IconSparkle />} onClick={() => useRouter.getState().go({ name: "setup" })}>
            {t("set.runSetup")}
          </Button>
        </div>
      </div>

      <div className="settings__grid">
        <Card className="settings__card">
          <h2 className="section-title">
            <IconMic /> {t("mic.microphone")}
          </h2>
          <div className="settings__row">
            <div className="grow">
              <Select
                label={t("mic.microphone")}
                value={micId}
                options={micOptions(mics)}
                onChange={(v) => s.set("micDeviceId", v === "default" ? undefined : v)}
              />
            </div>
            <Button size="sm" variant="ghost" onClick={() => void refresh(true)}>
              {t("set.refreshList")}
            </Button>
            <Button size="sm" variant="cyan" icon={<IconMic />} onClick={() => useRouter.getState().go({ name: "micCheck" })}>
              {t("sheet.testMic")}
            </Button>
          </div>
          <div className="k-field">
            <span className="k-field__label">{t("set.inputChannel")}</span>
            <Tabs label={t("set.inputChannel")} value={String(s.micChannel)} onChange={(v) => s.set("micChannel", Number(v))} options={CHANNEL_OPTIONS} size="sm" />
            <small className="k-field__hint">{t("set.channelHint")}</small>
          </div>

          <div className="settings__latency">
            <div className="row">
              <h3 className="grow">{t("set.micDelay")}</h3>
              <Badge tone={s.micLatency[micId] != null ? "ok" : "amber"}>{s.micLatency[micId] != null ? t("set.calibrated") : t("set.default")}</Badge>
            </div>
            <p className="muted">
              {t("set.delayBody")}
            </p>
            <div className="row">
              <Button variant="cyan" icon={<IconWave />} disabled={calibrating} onClick={calibrate}>
                {calibrating ? t("set.listening") : t("set.calibrate")}
              </Button>
              {calResult && <span className="settings__cal">{calResult}</span>}
            </div>
            <Slider
              label={t("set.manualDelay")}
              value={latency}
              min={0}
              max={600}
              step={10}
              format={(v) => `${v} ms`}
              onChange={(v) => s.setLatency(s.micDeviceId, v)}
            />
            <small className="k-field__hint">
              {t("set.delayHintPre", { ms: DEFAULT_LATENCY_MS })}<b>{t("set.leftRight")}</b>{t("set.delayHintPost")}
            </small>
          </div>
        </Card>

        <div className="settings__col">
          <Card className="settings__card">
            <h2 className="section-title">
              <IconWave /> {t("set.singing")}
            </h2>
            <div className="k-field">
              <span className="k-field__label">{t("set.defaultDifficulty")}</span>
              <Tabs
                label={t("set.defaultDifficulty")}
                value={s.defaultDifficulty}
                onChange={(v) => s.set("defaultDifficulty", v)}
                options={DIFFICULTY_OPTIONS}
              />
              <small className="k-field__hint">{t("set.diffHint")}</small>
            </div>
            <Slider
              label={t("set.guideVolume")}
              value={s.guideVolume}
              min={0}
              max={100}
              step={5}
              color="var(--p1)"
              format={(v) => `${v}%`}
              onChange={(v) => s.set("guideVolume", v)}
            />
            <Field
              label={t("set.yourName")}
              value={s.playerName}
              maxLength={24}
              onChange={(e) => s.set("playerName", e.target.value)}
            />
          </Card>

          <Card className="settings__card">
            <h2 className="section-title">
              <IconExpand /> {t("set.display")}
            </h2>
            <div className="k-field">
              <span className="k-field__label">{t("set.language")}</span>
              <Tabs<LangSetting>
                label={t("set.language")}
                value={s.language}
                onChange={(v) => s.set("language", v)}
                options={LANGUAGE_OPTIONS}
              />
              <small className="k-field__hint">{t("set.languageHint")}</small>
            </div>
            <div className="k-field">
              <span className="k-field__label">{t("set.textSize")}</span>
              <Tabs<UiScale>
                label={t("set.textSize")}
                value={s.uiScale}
                onChange={(v) => s.set("uiScale", v)}
                options={UI_SCALES.map((o) => ({ value: o.value, label: o.label }))}
              />
              <small className="k-field__hint">
                {t("set.textSizeHint", { hint: UI_SCALES.find((o) => o.value === s.uiScale)?.hint ?? "" })}
              </small>
            </div>
            <Toggle
              label={t("set.fullscreen")}
              hint={t("set.fullscreenHint")}
              checked={s.fullscreen}
              onChange={(on) => {
                s.set("fullscreen", on);
                void platform.setFullscreen(on).catch(() => undefined);
              }}
            />
          </Card>
        </div>

        <Card className="settings__card">
          <h2 className="section-title">
            <IconLibrary /> {t("nav.library")}
          </h2>
          <div className="settings__path">
            <IconFolder />
            <code>{libDir || "..."}</code>
          </div>
          <div className="row">
            <Button icon={<IconFolder />} disabled={!desktop} onClick={() => void platform.openLibraryDir().catch(() => undefined)}>
              {t("set.openLibrary")}
            </Button>
            <Button
              variant="ghost"
              onClick={async () => {
                await useLibraryStore.getState().refresh();
                toast(t("set.rescanned", { songs: t("common.songs", { count: useLibraryStore.getState().songs.length }) }), "ok");
              }}
            >
              {t("set.rescan")}
            </Button>
          </div>
          {!desktop && <small className="k-field__hint">{t("set.libraryWeb")}</small>}
        </Card>

        <Card className="settings__card">
          <h2 className="section-title">
            <IconLink /> Suno
          </h2>
          <SunoSignIn>
            <div className="settings__row settings__row--end">
              <div className="grow">
                <Field
                  label={t("set.sunoToken")}
                  type={showToken ? "text" : "password"}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder={t("set.sunoPlaceholder")}
                  value={s.sunoToken}
                  onChange={(e) => s.set("sunoToken", e.target.value.trim())}
                />
              </div>
              <Button size="md" variant="ghost" onClick={() => setShowToken((v) => !v)}>
                {showToken ? t("set.hide") : t("set.show")}
              </Button>
            </div>
            <div className="settings__help">
              <b>{t("set.howTo")}</b> {t("set.howTo1")} <code>__session</code>{t("set.howTo2")} <code>__session</code> {t("set.howTo3")}{" "}
              <code>__client=</code> {t("set.howTo4")} <code>__client</code> {t("set.howTo5")}
            </div>
          </SunoSignIn>
        </Card>

        <VoiceSettingsCard />
        <SingersCard />
        <RecordingsCard />
        <SettingsDiagnostics />
        <AboutUpdatesCard />
      </div>
    </div>
  );
}

/** Everyone who sang here before: songs sung, best titles. Used for quick picks in the song sheet. */
function SingersCard() {
  useScoresLoaded();
  const singers = useScores((s) => s.singers);
  const forget = useScores((s) => s.forgetSinger);
  const list = sortedSingers(singers);
  const t = useT();
  return (
    <Card className="settings__card">
      <h2 className="section-title">
        <IconUsers /> {t("sheet.singers")}
      </h2>
      {list.length === 0 ? (
        <div className="muted">{t("set.singersEmpty")}</div>
      ) : (
        <ul className="singers-list" data-testid="singers-list">
          {list.map((sg, i) => (
            <li key={sg.name} className="singers-list__row">
              <Avatar name={sg.name} color={PLAYER_COLORS[i % PLAYER_COLORS.length]} size="sm" />
              <div>
                <b>{sg.name}</b>
                <div className="singers-list__best">
                  {sg.best.length ? sg.best.map((b) => `${b.title} ${fmtScore(b.score)}`).join(" · ") : "—"}
                </div>
              </div>
              <span className="muted">
                {t("common.songs", { count: sg.songs })}
              </span>
              <Button size="sm" variant="ghost" icon={<IconTrash />} aria-label={t("set.forget", { name: sg.name })} onClick={() => forget(sg.name)} />
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

/** setting read by the results screen (stage/replay.ts RECORD_SETTING); off by default for privacy */
const RECORD_KEY = "recordPerformances";

/** "Record performances" toggle + saved recordings (play / delete / open folder / download). */
function RecordingsCard() {
  const api = platform.recordings;
  const t = useT();
  const [on, setOn] = useState(false);
  const [list, setList] = useState<RecordingFile[] | null>(null);
  const [playing, setPlaying] = useState<string | null>(null);
  const [audio] = useState(() => (typeof Audio !== "undefined" ? new Audio() : null));
  const [links, setLinks] = useState<Record<string, string>>({});

  const reload = () => {
    if (!api) return setList([]);
    api.list().then(setList, () => setList([]));
  };
  useEffect(() => {
    void platform.getSetting<boolean>(RECORD_KEY, false).then(setOn, () => undefined);
    reload();
    if (!audio) return;
    const end = () => setPlaying(null);
    audio.addEventListener("ended", end);
    return () => {
      audio.pause();
      audio.removeEventListener("ended", end);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    // web: blob URLs for download links
    if (!api?.canDownload || !list) return;
    let live = true;
    void Promise.all(list.map(async (r) => [r.id, await api.url(r).catch(() => "")] as const)).then((kv) => live && setLinks(Object.fromEntries(kv)));
    return () => {
      live = false;
    };
  }, [api, list]);

  const play = async (r: RecordingFile) => {
    if (!audio || !api) return;
    if (playing === r.id) {
      audio.pause();
      setPlaying(null);
      return;
    }
    try {
      audio.src = await api.url(r);
      await audio.play();
      setPlaying(r.id);
    } catch (e) {
      toast(t("rec.playFailed"), "error");
      console.warn(e);
    }
  };
  const remove = async (r: RecordingFile) => {
    if (!api) return;
    if (playing === r.id) audio?.pause();
    try {
      await api.remove(r);
      toast(t("rec.deleted"), "ok");
    } catch (e) {
      toast(t("rec.deleteFailed"), "error");
      console.warn(e);
    }
    reload();
  };
  const fmtSize = (b: number) => (b > 1e6 ? `${fmtNumber(b / 1e6, { minimumFractionDigits: 1, maximumFractionDigits: 1 })} MB` : `${Math.max(1, Math.round(b / 1e3))} KB`);

  return (
    <Card className="settings__card" data-testid="recordings-card">
      <h2 className="section-title">
        <IconWave /> {t("rec.title")}
      </h2>
      <Toggle
        label={t("rec.toggle")}
        hint={
          platform.kind === "tauri"
            ? t("rec.hintDesktop")
            : t("rec.hintWeb")
        }
        checked={on}
        onChange={(v) => {
          setOn(v);
          void platform.setSetting(RECORD_KEY, v).catch(() => undefined);
        }}
      />
      {!api ? (
        <div className="muted">{t("rec.unavailable")}</div>
      ) : list === null ? (
        <div className="muted">{t("common.loading")}</div>
      ) : list.length === 0 ? (
        <div className="muted">{t("rec.empty")}</div>
      ) : (
        <ul className="singers-list" data-testid="recordings-list">
          {list.map((r) => (
            <li key={r.id} className="singers-list__row">
              <Button
                size="sm"
                variant="ghost"
                icon={playing === r.id ? <IconPause /> : <IconPlay />}
                aria-label={t(playing === r.id ? "rec.stop" : "rec.play", { name: r.name })}
                onClick={() => void play(r)}
              />
              <div>
                <b>
                  {r.songTitle} · {r.singer}
                </b>
                <div className="singers-list__best">
                  {r.kind === "mix" ? t("rec.mix") : t("rec.voice")} · {fmtDate(r.createdAt, { dateStyle: "medium", timeStyle: "short" })} · {fmtSize(r.size)}
                </div>
              </div>
              <span className="row">
                {api.openFolder && (
                  <Button size="sm" variant="ghost" icon={<IconFolder />} aria-label={t("rec.openFolder", { name: r.name })} onClick={() => void api.openFolder!(r).catch(() => undefined)} />
                )}
                {links[r.id] && (
                  <a className="k-btn k-btn--ghost k-btn--sm" style={{ textDecoration: "none" }} href={links[r.id]} download={r.name}>
                    {t("rec.download")}
                  </a>
                )}
              </span>
              <Button size="sm" variant="ghost" icon={<IconTrash />} aria-label={t("rec.delete", { name: r.name })} onClick={() => void remove(r)} />
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
