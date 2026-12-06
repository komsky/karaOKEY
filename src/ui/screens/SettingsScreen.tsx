import { useEffect, useState } from "react";
import { platform, getAudioEngine } from "../deps";
import { useSettings, DEFAULT_LATENCY_MS, UI_SCALES, type UiScale } from "../../state/settings";
import { useRouter } from "../../state/router";
import { useLibraryStore } from "../../state/library";
import { toast } from "../../state/toasts";
import { Button, Card, Field, Select, Slider, Tabs, Toggle, Badge, Avatar } from "../components";
import { IconFolder, IconMic, IconWave, IconExpand, IconLink, IconLibrary, IconSparkle, IconUsers, IconTrash } from "../Icons";
import { useScores, useScoresLoaded, sortedSingers } from "../../state/scores";
import { PLAYER_COLORS } from "../../state/party";
import { fmtScore } from "../Scores";
import "../scores.css";
import { useMics, micOptions, DIFFICULTY_OPTIONS, CHANNEL_OPTIONS } from "../hooks";
import "./settings.css";

export function SettingsScreen() {
  const s = useSettings();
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
        setCalResult("Couldn't hear the beeps. Turn the TV volume up, hold the mic near a speaker and try again, or set the delay by hand.");
      } else {
        const rounded = Math.round(ms / 10) * 10;
        s.setLatency(s.micDeviceId, rounded);
        setCalResult(`Measured ${Math.round(ms)} ms. Saved ${rounded} ms for this mic.`);
        toast(`Mic delay set to ${rounded} ms`, "ok");
      }
    } catch (e) {
      setCalResult("Calibration failed: " + String((e as Error)?.message ?? e));
    } finally {
      setCalibrating(false);
    }
  };

  return (
    <div className="screen settings">
      <div className="screen__head">
        <div className="screen__title">
          <span className="eyebrow">Settings</span>
          <h1>Sound check</h1>
          <p className="lede">Set up the mic once before the party. Everything is saved on this computer.</p>
        </div>
        <div className="row">
          <Button size="lg" icon={<IconSparkle />} onClick={() => useRouter.getState().go({ name: "setup" })}>
            Run setup again
          </Button>
        </div>
      </div>

      <div className="settings__grid">
        <Card className="settings__card">
          <h2 className="section-title">
            <IconMic /> Microphone
          </h2>
          <div className="settings__row">
            <div className="grow">
              <Select
                label="Microphone"
                value={micId}
                options={micOptions(mics)}
                onChange={(v) => s.set("micDeviceId", v === "default" ? undefined : v)}
              />
            </div>
            <Button size="sm" variant="ghost" onClick={() => void refresh(true)}>
              Refresh list
            </Button>
            <Button size="sm" variant="cyan" icon={<IconMic />} onClick={() => useRouter.getState().go({ name: "micCheck" })}>
              Test mic
            </Button>
          </div>
          <div className="k-field">
            <span className="k-field__label">Input channel</span>
            <Tabs label="Input channel" value={String(s.micChannel)} onChange={(v) => s.set("micChannel", Number(v))} options={CHANNEL_OPTIONS} size="sm" />
            <small className="k-field__hint">Two singers on one stereo interface: singer 1 on Left, singer 2 on Right.</small>
          </div>

          <div className="settings__latency">
            <div className="row">
              <h3 className="grow">Mic delay</h3>
              <Badge tone={s.micLatency[micId] != null ? "ok" : "amber"}>{s.micLatency[micId] != null ? "Calibrated" : "Default"}</Badge>
            </div>
            <p className="muted">
              Speakers and USB mics add delay, which makes perfect singing score late. Calibrate plays a few beeps through the speakers and
              listens with the mic.
            </p>
            <div className="row">
              <Button variant="cyan" icon={<IconWave />} disabled={calibrating} onClick={calibrate}>
                {calibrating ? "Listening..." : "Calibrate"}
              </Button>
              {calResult && <span className="settings__cal">{calResult}</span>}
            </div>
            <Slider
              label="Manual delay"
              value={latency}
              min={0}
              max={600}
              step={10}
              format={(v) => `${v} ms`}
              onChange={(v) => s.setLatency(s.micDeviceId, v)}
            />
            <small className="k-field__hint">
              Saved per microphone. Default {DEFAULT_LATENCY_MS} ms. Use <b>Left/Right</b> to adjust in 10 ms steps.
            </small>
          </div>
        </Card>

        <div className="settings__col">
          <Card className="settings__card">
            <h2 className="section-title">
              <IconWave /> Singing
            </h2>
            <div className="k-field">
              <span className="k-field__label">Default difficulty</span>
              <Tabs
                label="Default difficulty"
                value={s.defaultDifficulty}
                onChange={(v) => s.set("defaultDifficulty", v)}
                options={DIFFICULTY_OPTIONS}
              />
              <small className="k-field__hint">Easy forgives about 2 semitones; any octave counts on every level.</small>
            </div>
            <Slider
              label="Guide vocal volume"
              value={s.guideVolume}
              min={0}
              max={100}
              step={5}
              color="var(--p1)"
              format={(v) => `${v}%`}
              onChange={(v) => s.set("guideVolume", v)}
            />
            <Field
              label="Your name (default singer 1)"
              value={s.playerName}
              maxLength={24}
              onChange={(e) => s.set("playerName", e.target.value)}
            />
          </Card>

          <Card className="settings__card">
            <h2 className="section-title">
              <IconExpand /> Display
            </h2>
            <div className="k-field">
              <span className="k-field__label">Text size</span>
              <Tabs<UiScale>
                label="Text size"
                value={s.uiScale}
                onChange={(v) => s.set("uiScale", v)}
                options={UI_SCALES.map((o) => ({ value: o.value, label: o.label }))}
              />
              <small className="k-field__hint">
                {UI_SCALES.find((o) => o.value === s.uiScale)?.hint}. Menus only; the sing screen sizes itself to the TV.
              </small>
            </div>
            <Toggle
              label="Fullscreen"
              hint="F11 toggles it anywhere"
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
            <IconLibrary /> Library
          </h2>
          <div className="settings__path">
            <IconFolder />
            <code>{libDir || "..."}</code>
          </div>
          <div className="row">
            <Button icon={<IconFolder />} disabled={!desktop} onClick={() => void platform.openLibraryDir().catch(() => undefined)}>
              Open library folder
            </Button>
            <Button
              variant="ghost"
              onClick={async () => {
                await useLibraryStore.getState().refresh();
                toast(`${useLibraryStore.getState().songs.length} songs in the library`, "ok");
              }}
            >
              Rescan
            </Button>
          </div>
          {!desktop && <small className="k-field__hint">The library folder lives on disk in the desktop app; the browser keeps songs in its own storage.</small>}
        </Card>

        <Card className="settings__card">
          <h2 className="section-title">
            <IconLink /> Suno
          </h2>
          <div className="settings__row settings__row--end">
            <div className="grow">
              <Field
                label="Suno token (optional)"
                type={showToken ? "text" : "password"}
                autoComplete="off"
                spellCheck={false}
                placeholder="Paste the __session cookie value"
                value={s.sunoToken}
                onChange={(e) => s.set("sunoToken", e.target.value.trim())}
              />
            </div>
            <Button size="md" variant="ghost" onClick={() => setShowToken((v) => !v)}>
              {showToken ? "Hide" : "Show"}
            </Button>
          </div>
          <div className="settings__help">
            <b>How to get it:</b> log in at suno.com in your browser, open developer tools (F12) &rsaquo; Application &rsaquo; Cookies &rsaquo;
            https://suno.com, and copy the value of the <code>__session</code> cookie. Suno needs it to hand over the song audio (the same
            file as its Download button) and its own word timing. A <code>__session</code> value expires after about an hour; for a
            long-lived login paste <code>__client=</code> followed by the <code>__client</code> cookie value instead. Stored only on this
            computer.
          </div>
        </Card>

        <SingersCard />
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
  return (
    <Card className="settings__card">
      <h2 className="section-title">
        <IconUsers /> Singers
      </h2>
      {list.length === 0 ? (
        <div className="muted">Nobody has sung yet. Names you sing under show up here and as quick picks on every song.</div>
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
                {sg.songs} {sg.songs === 1 ? "song" : "songs"}
              </span>
              <Button size="sm" variant="ghost" icon={<IconTrash />} aria-label={`Forget ${sg.name}`} onClick={() => forget(sg.name)} />
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
