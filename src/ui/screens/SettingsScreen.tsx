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
        <RecordingsCard />
        <SettingsDiagnostics />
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

/** setting read by the results screen (stage/replay.ts RECORD_SETTING); off by default for privacy */
const RECORD_KEY = "recordPerformances";

/** "Record performances" toggle + saved recordings (play / delete / open folder / download). */
function RecordingsCard() {
  const api = platform.recordings;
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
      toast("Couldn't play the recording", "error");
      console.warn(e);
    }
  };
  const remove = async (r: RecordingFile) => {
    if (!api) return;
    if (playing === r.id) audio?.pause();
    try {
      await api.remove(r);
      toast("Recording deleted", "ok");
    } catch (e) {
      toast("Couldn't delete the recording", "error");
      console.warn(e);
    }
    reload();
  };
  const fmtSize = (b: number) => (b > 1e6 ? `${(b / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1e3))} KB`);

  return (
    <Card className="settings__card" data-testid="recordings-card">
      <h2 className="section-title">
        <IconWave /> Recordings
      </h2>
      <Toggle
        label="Record performances"
        hint={
          platform.kind === "tauri"
            ? "Save each singer's voice and a mix with the music to the song's recordings folder. Replays on the results screen work either way and are never saved unless this is on."
            : "Keep each singer's voice and a mix with the music in this browser. Replays on the results screen work either way and are never saved unless this is on."
        }
        checked={on}
        onChange={(v) => {
          setOn(v);
          void platform.setSetting(RECORD_KEY, v).catch(() => undefined);
        }}
      />
      {!api ? (
        <div className="muted">Saving recordings isn't available here; replays still work on the results screen.</div>
      ) : list === null ? (
        <div className="muted">Loading…</div>
      ) : list.length === 0 ? (
        <div className="muted">No recordings yet.</div>
      ) : (
        <ul className="singers-list" data-testid="recordings-list">
          {list.map((r) => (
            <li key={r.id} className="singers-list__row">
              <Button
                size="sm"
                variant="ghost"
                icon={playing === r.id ? <IconPause /> : <IconPlay />}
                aria-label={`${playing === r.id ? "Stop" : "Play"} ${r.name}`}
                onClick={() => void play(r)}
              />
              <div>
                <b>
                  {r.songTitle} · {r.singer}
                </b>
                <div className="singers-list__best">
                  {r.kind === "mix" ? "Mix with music" : "Voice only"} · {new Date(r.createdAt).toLocaleString()} · {fmtSize(r.size)}
                </div>
              </div>
              <span className="row">
                {api.openFolder && (
                  <Button size="sm" variant="ghost" icon={<IconFolder />} aria-label={`Open folder of ${r.name}`} onClick={() => void api.openFolder!(r).catch(() => undefined)} />
                )}
                {links[r.id] && (
                  <a className="k-btn k-btn--ghost k-btn--sm" style={{ textDecoration: "none" }} href={links[r.id]} download={r.name}>
                    Download
                  </a>
                )}
              </span>
              <Button size="sm" variant="ghost" icon={<IconTrash />} aria-label={`Delete ${r.name}`} onClick={() => void remove(r)} />
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
