import { useEffect, useRef, useState, type ReactNode } from "react";
import { platform, getAudioEngine } from "../deps";
import type { AnalyzerStatus } from "../../platform/types";
import { useSettings, DEFAULT_LATENCY_MS, UI_SCALES, type UiScale } from "../../state/settings";
import { useRouter } from "../../state/router";
import { toast } from "../../state/toasts";
import { Badge, Button, Card, Field, Kbd, ProgressBar, Slider, Tabs, Toggle, cx } from "../components";
import { IconBack, IconCheck, IconExpand, IconMic, IconSparkle, IconWave, IconLibrary, IconLink } from "../Icons";
import { Logo } from "../TopBar";
import { useMics } from "../hooks";
import { focusFirst, useEscape } from "../nav";
import { useMicStream } from "../mic/useMicStream";
import { MicMeter } from "../mic/MicMeter";
import { MicPicker, MicCheckPanel } from "../mic/MicPanels";
import { runClapTest, CLAP_BEATS, CLAP_COUNT_IN } from "../mic/clapTest";
import "../mic/mic.css";
import "./wizard.css";
import { useT, isDefaultPlayerName, LANGUAGE_OPTIONS, type LangSetting, type MsgKey } from "../../i18n";
import { SunoSignIn } from "../suno/SunoSignIn";

const STEPS = [
  { id: "welcome", label: "wiz.stepWelcome" },
  { id: "mic", label: "wiz.stepMic" },
  { id: "pitch", label: "wiz.stepPitch" },
  { id: "delay", label: "wiz.stepDelay" },
  { id: "display", label: "set.display" },
  { id: "analyzer", label: "an.title" },
  { id: "done", label: "common.done" },
] as const satisfies readonly { id: string; label: MsgKey }[];

/** First-run setup: name, mic, live pitch check, delay calibration, screen size, analyzer. */
export function SetupWizard() {
  const s = useSettings();
  const t = useT();
  const [step, setStep] = useState(0);
  const panelRef = useRef<HTMLElement>(null);
  const rerun = useRef(s.firstRunDone).current;
  const last = STEPS.length - 1;

  const finish = () => {
    useSettings.getState().set("firstRunDone", true);
    useRouter.getState().tab({ name: "library" });
  };
  const next = () => (step >= last ? finish() : setStep(step + 1));
  const prev = () => setStep((v) => Math.max(0, v - 1));
  useEscape(() => {
    if (step > 0) prev();
    else if (rerun) useRouter.getState().back();
  });

  // focus the step's primary control when the step changes
  useEffect(() => {
    const tm = setTimeout(() => panelRef.current && focusFirst(panelRef.current.closest(".wiz") as HTMLElement), 40);
    return () => clearTimeout(tm);
  }, [step]);

  // PageDown / PageUp step through the wizard from anywhere (remote-friendly)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "PageDown") {
        e.preventDefault();
        setStep((v) => Math.min(last, v + 1));
      } else if (e.key === "PageUp") {
        e.preventDefault();
        setStep((v) => Math.max(0, v - 1));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [last]);

  const id = STEPS[step].id;
  return (
    <div className="wiz" data-step={id}>
      <header className="wiz__head">
        <Logo />
        <ol className="wiz__steps" aria-label={t("wiz.steps")}>
          {STEPS.map((st, i) => (
            <li key={st.id} className={cx("wiz__step", i === step && "is-active", i < step && "is-done")} aria-current={i === step ? "step" : undefined}>
              <span className="wiz__dot">{i < step ? <IconCheck /> : i + 1}</span>
              <span className="wiz__steplabel">{t(st.label)}</span>
            </li>
          ))}
        </ol>
        <Button size="sm" variant="ghost" onClick={finish} data-nav-skip="" className={cx("wiz__skip", step === last && "is-hidden")}>
          {rerun ? t("wiz.close") : t("wiz.skip")}
        </Button>
      </header>

      <section className="wiz__panel" key={id} ref={panelRef} aria-labelledby="wiz-title">
        {id === "welcome" && <WelcomeStep onEnter={next} />}
        {id === "mic" && <MicStep />}
        {id === "pitch" && <PitchStep />}
        {id === "delay" && <DelayStep />}
        {id === "display" && <DisplayStep />}
        {id === "analyzer" && <AnalyzerStep />}
        {id === "done" && <DoneStep />}
      </section>

      <footer className="wiz__foot">
        <div className="wiz__footside">
          {step > 0 && (
            <Button size="lg" variant="ghost" icon={<IconBack />} onClick={prev}>
              {t("common.back")}
            </Button>
          )}
        </div>
        <div className="keyhints wiz__keys" aria-hidden="true">
          <span>
            <Kbd>&larr;</Kbd>
            <Kbd>&rarr;</Kbd>
            <Kbd>&uarr;</Kbd>
            <Kbd>&darr;</Kbd> {t("wiz.keyMove")}
          </span>
          <span>
            <Kbd>Enter</Kbd> {t("wiz.keySelect")}
          </span>
          <span>
            <Kbd>Esc</Kbd> {t("lib.hintBack")}
          </span>
        </div>
        <div className="wiz__footside wiz__footside--end">
          <Button size="xl" variant="primary" onClick={next} autoFocusNav={id !== "welcome" && id !== "delay"} className="wiz__next">
            {id === "welcome" ? t("wiz.letsGo") : id === "done" ? t("wiz.startSinging") : id === "analyzer" ? t("wiz.nextOrSkip") : t("common.next")}
          </Button>
        </div>
      </footer>
    </div>
  );
}

function StepTitle({ n, title, lede, eyebrowTone }: { n: number; title: ReactNode; lede?: ReactNode; eyebrowTone?: "p1" | "gold" }) {
  const t = useT();
  return (
    <div className="wiz__title">
      <span className={cx("eyebrow", eyebrowTone && `eyebrow--${eyebrowTone}`)}>
        {t("wiz.stepOf", { n, total: STEPS.length })}
      </span>
      <h1 id="wiz-title">{title}</h1>
      {lede && <p className="lede">{lede}</p>}
    </div>
  );
}

/* ---------- 1. Welcome ---------- */
function WelcomeStep({ onEnter }: { onEnter: () => void }) {
  const s = useSettings();
  const t = useT();
  const [name, setName] = useState(isDefaultPlayerName(s.playerName) ? "" : s.playerName);
  return (
    <div className="wiz__welcome">
      <div className="wiz__hero" aria-hidden="true">
        <span className="wiz__heromic">
          <IconMic />
        </span>
      </div>
      <div className="wiz__welcometext">
        <StepTitle
          n={1}
          eyebrowTone="p1"
          title={
            <>
              {t("wiz.welcome")} <span className="wiz__brand">KaraOKEY</span>
            </>
          }
          lede={t("wiz.welcomeLede")}
        />
        <div className="wiz__name">
          <Field
            label={t("wiz.nameLabel")}
            placeholder={t("wiz.namePlaceholder")}
            maxLength={24}
            value={name}
            autoFocus
            data-autofocus=""
            onChange={(e) => {
              setName(e.target.value);
              useSettings.getState().set("playerName", e.target.value.trim() || t("player.default", { n: 1 }));
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                onEnter();
              }
            }}
            hint={t("wiz.nameHint")}
          />
        </div>
        <div className="k-field wiz__lang">
          <span className="k-field__label">{t("set.language")}</span>
          <Tabs<LangSetting> label={t("set.language")} value={s.language} onChange={(v) => s.set("language", v)} options={LANGUAGE_OPTIONS} />
        </div>
      </div>
    </div>
  );
}

/* ---------- 2. Mic ---------- */
function MicStep() {
  const s = useSettings();
  const stream = useMicStream(s.micDeviceId, s.micChannel);
  const t = useT();
  return (
    <>
      <StepTitle n={2} title={t("wiz.micTitle")} lede={t("wiz.micLede")} />
      <Card className="wiz__card">
        <MicPicker />
        <MicMeter stream={stream} />
      </Card>
      <p className="muted wiz__note">
        {t("wiz.micNotePre")}<b>{t("mic.chLeft")}</b>{t("wiz.micNotePost")}
      </p>
    </>
  );
}

/* ---------- 3. Mic check (pitch) ---------- */
function PitchStep() {
  const t = useT();
  return (
    <>
      <StepTitle
        n={3}
        title={t("wiz.pitchTitle")}
        lede={t("wiz.pitchLede")}
      />
      <Card className="wiz__card">
        <MicCheckPanel />
      </Card>
    </>
  );
}

/* ---------- 4. Delay calibration ---------- */
function DelayStep() {
  const s = useSettings();
  const t = useT();
  const micId = s.micDeviceId ?? "default";
  const latency = s.latencyFor(s.micDeviceId);
  const calibrated = s.micLatency[micId] != null;
  const [busy, setBusy] = useState<"beeps" | "clap" | null>(null);
  const [msg, setMsg] = useState<{ tone: "ok" | "warn"; text: string } | null>(null);
  const [failed, setFailed] = useState(false);
  const [beat, setBeat] = useState<number | null>(null);
  const abort = useRef<AbortController | null>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  useEffect(() => () => abort.current?.abort(), []);
  // the pressed button was disabled while busy: hand focus back (to the clap test after a miss)
  useEffect(() => {
    if (busy || !cardRef.current) return;
    const a = document.activeElement;
    if (!a || a === document.body) {
      const tm = setTimeout(() => cardRef.current && focusFirst(cardRef.current), 30);
      return () => clearTimeout(tm);
    }
  }, [busy, failed]);

  const save = (ms: number, how: string) => {
    const rounded = Math.round(ms / 10) * 10;
    s.setLatency(s.micDeviceId, rounded);
    setMsg({ tone: "ok", text: t("wiz.saved", { how, ms: Math.round(ms), saved: rounded }) });
    setFailed(false);
    toast(t("set.calToast", { ms: rounded }), "ok");
  };

  const beeps = async () => {
    setBusy("beeps");
    setMsg(null);
    try {
      const ms = await getAudioEngine().calibrateLatency(s.micDeviceId);
      if (ms == null) {
        setFailed(true);
        setMsg({ tone: "warn", text: t("wiz.noBeeps") });
      } else save(ms, t("wiz.measured"));
    } catch (e) {
      setFailed(true);
      setMsg({ tone: "warn", text: t("set.calFailed", { error: String((e as Error)?.message ?? e) }) });
    } finally {
      setBusy(null);
    }
  };

  const clap = async () => {
    setBusy("clap");
    setMsg(null);
    setBeat(-CLAP_COUNT_IN - 1);
    abort.current = new AbortController();
    try {
      const ms = await runClapTest(s.micDeviceId, s.micChannel, setBeat, abort.current.signal);
      if (ms == null) setMsg({ tone: "warn", text: t("wiz.noClaps") });
      else save(ms, t("wiz.clapTest"));
    } catch (e) {
      setMsg({ tone: "warn", text: t("wiz.clapFailed", { error: String((e as Error)?.message ?? e) }) });
    } finally {
      setBusy(null);
      setBeat(null);
    }
  };

  return (
    <>
      <StepTitle
        n={4}
        title={t("wiz.delayTitle")}
        lede={t("wiz.delayLede")}
      />
      <div className="wiz__delay">
        <div className="k-card wiz__card wiz__delaycard" ref={cardRef}>
          <div className="wiz__delaybig">
            <span className="wiz__delayms">{latency}</span>
            <span className="wiz__delayunit">ms</span>
            <Badge tone={calibrated ? "ok" : "amber"}>{calibrated ? t("set.calibrated") : t("wiz.defaultMs", { ms: DEFAULT_LATENCY_MS })}</Badge>
          </div>
          {busy === "clap" && beat != null ? (
            <ClapBeat beat={beat} />
          ) : (
            <ol className="wiz__how">
              <li>{t("wiz.how1")}</li>
              <li>{t("wiz.how2")}</li>
              <li>{t("wiz.how3")}</li>
            </ol>
          )}
          <div className="row">
            <Button variant="cyan" size="lg" icon={<IconWave />} disabled={!!busy} onClick={beeps} autoFocusNav={!failed}>
              {busy === "beeps" ? t("set.listening") : calibrated ? t("wiz.measureAgain") : t("wiz.playBeeps")}
            </Button>
            <Button size="lg" variant={failed ? "gold" : "secondary"} disabled={!!busy} onClick={clap} autoFocusNav={failed}>
              {busy === "clap" ? t("wiz.clapAlong") : t("wiz.clapInstead")}
            </Button>
          </div>
          {msg && (
            <div className={cx("wiz__msg", `wiz__msg--${msg.tone}`)} role="status">
              {msg.text}
            </div>
          )}
        </div>
        <Card className="wiz__card">
          <h2 className="section-title">{t("wiz.fineTune")}</h2>
          <Slider
            label={t("set.micDelay")}
            value={latency}
            min={0}
            max={600}
            step={10}
            format={(v) => `${v} ms`}
            onChange={(v) => s.setLatency(s.micDeviceId, v)}
          />
          <p className="muted">
            {t("wiz.fineUse")} <Kbd>&larr;</Kbd> <Kbd>&rarr;</Kbd> {t("wiz.fineBody", { beats: CLAP_BEATS })}
          </p>
        </Card>
      </div>
    </>
  );
}

function ClapBeat({ beat }: { beat: number }) {
  const countIn = beat <= 0;
  const t = useT();
  return (
    <div className="wiz__clap" aria-live="polite">
      <span key={beat} className={cx("wiz__clapdot", countIn ? "is-count" : "is-clap")}>
        {beat < -CLAP_COUNT_IN ? "" : countIn ? CLAP_COUNT_IN + beat + 1 : beat}
      </span>
      <span className="wiz__claptext">{beat < -CLAP_COUNT_IN ? t("wiz.getReady") : countIn ? t("wiz.countIn") : t("wiz.clapEvery")}</span>
    </div>
  );
}

/* ---------- 5. Display ---------- */
function DisplayStep() {
  const s = useSettings();
  const t = useT();
  return (
    <>
      <StepTitle n={5} title={t("wiz.displayTitle")} lede={t("wiz.displayLede")} />
      <div className="wiz__display">
        <Card className="wiz__card">
          <div className="k-field">
            <span className="k-field__label">{t("set.textSize")}</span>
            <Tabs<UiScale>
              label={t("set.textSize")}
              size="lg"
              value={s.uiScale}
              onChange={(v) => s.set("uiScale", v)}
              options={UI_SCALES.map((o) => ({ value: o.value, label: o.label }))}
            />
            <small className="k-field__hint">{t("wiz.textSizeHint", { hint: UI_SCALES.find((o) => o.value === s.uiScale)?.hint ?? "" })}</small>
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
        <Card className="wiz__card wiz__sample" aria-hidden="true">
          <span className="eyebrow">{t("sheet.preview")}</span>
          <div className="wiz__samplesong">
            <span className="wiz__samplecover">
              <IconLibrary />
            </span>
            <div>
              <b>{t("wiz.sampleTitle")}</b>
              <div className="muted">{t("wiz.sampleArtist")} · 3:24</div>
            </div>
          </div>
          <p className="wiz__sampletext">{t("wiz.sampleText")}</p>
          <span className="wiz__sampleicon">
            <IconExpand />
          </span>
        </Card>
      </div>
    </>
  );
}

/* ---------- 6. AI analyzer ---------- */
function AnalyzerStep() {
  const s = useSettings();
  const t = useT();
  const desktop = platform.kind === "tauri";
  const [status, setStatus] = useState<AnalyzerStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [log, setLog] = useState<string[]>([]);
  const logRef = useRef<HTMLPreElement>(null);
  const refresh = () =>
    platform
      .analyzerStatus()
      .then(setStatus)
      .catch((e) => setStatus({ installed: false, message: String((e as Error)?.message ?? e) }));
  useEffect(() => {
    void refresh();
  }, []);
  useEffect(() => {
    logRef.current?.scrollTo({ top: logRef.current.scrollHeight });
  }, [log]);
  const setup = async () => {
    setBusy(true);
    setLog([]);
    try {
      await platform.setupAnalyzer((line) => setLog((l) => [...l.slice(-200), line]));
      toast(t("an.readyToast"), "ok");
    } catch (e) {
      setLog((l) => [...l, "ERROR: " + String((e as Error)?.message ?? e)]);
      toast(t("an.failedToast"), "error");
    } finally {
      setBusy(false);
      void refresh();
    }
  };
  return (
    <>
      <StepTitle
        n={6}
        eyebrowTone="gold"
        title={t("wiz.anTitle")}
        lede={t("wiz.anLede")}
      />
      <div className="wiz__display">
        <Card className="wiz__card" glow={status?.installed ? undefined : "gold"}>
          <div className="row">
            <h2 className="section-title grow">
              <IconSparkle /> {t("an.title")}
            </h2>
            {status == null ? (
              <Badge>{t("an.checking")}</Badge>
            ) : status.installed ? (
              <Badge tone="ok">{t("status.ready")}{status.device ? ` · ${status.device.toUpperCase()}` : ""}</Badge>
            ) : desktop ? (
              <Badge tone="amber">{t("an.notSetUp")}</Badge>
            ) : (
              <Badge>{t("wiz.desktopOnly")}</Badge>
            )}
          </div>
          <p className="muted">
            {status?.installed
              ? t("wiz.anReady")
              : desktop
                ? t("wiz.anSetup")
                : t("wiz.anWeb")}
          </p>
          {desktop && (
            <Button variant={status?.installed ? "secondary" : "gold"} size="lg" icon={<IconSparkle />} disabled={busy} onClick={setup} autoFocusNav={!status?.installed}>
              {busy ? t("an.settingUp") : status?.installed ? t("wiz.repair") : t("an.setup")}
            </Button>
          )}
          {busy && <ProgressBar value={0} indeterminate tone="gold" label={t("an.setupLabel")} />}
          {log.length > 0 && (
            <pre className="wiz__log" ref={logRef} tabIndex={0} aria-label={t("an.log")}>
              {log.join("\n")}
            </pre>
          )}
        </Card>
        <Card className="wiz__card">
          <h2 className="section-title">
            <IconLink /> {t("wiz.sunoTitle")}
          </h2>
          <SunoSignIn>
            <Field
              label={t("wiz.sunoToken")}
              type="password"
              autoComplete="off"
              spellCheck={false}
              placeholder={t("set.sunoPlaceholder")}
              value={s.sunoToken}
              onChange={(e) => s.set("sunoToken", e.target.value.trim())}
            />
            <p className="muted wiz__small">
              {t("wiz.sunoHow1")} <Kbd>F12</Kbd> {t("wiz.sunoHow2")} <code>__session</code>
              {t("wiz.sunoHow3")} <code>__client=</code> {t("wiz.sunoHow4")} <code>__client</code> {t("wiz.sunoHow5")}
            </p>
          </SunoSignIn>
        </Card>
      </div>
    </>
  );
}

/* ---------- 7. Done ---------- */
function DoneStep() {
  const s = useSettings();
  const { mics } = useMics();
  const t = useT();
  const mic = s.micDeviceId ? (mics.find((m) => m.deviceId === s.micDeviceId)?.label ?? t("wiz.selectedMic")) : t("mic.systemDefault");
  const calibrated = s.micLatency[s.micDeviceId ?? "default"] != null;
  const rows: [string, ReactNode][] = [
    [t("wiz.sumSinger"), s.playerName || t("player.default", { n: 1 })],
    [t("wiz.stepMic"), `${mic} · ${s.micChannel === 1 ? t("mic.chRight") : t("mic.chLeft")}`],
    [t("wiz.stepDelay"), `${s.latencyFor(s.micDeviceId)} ms${calibrated ? t("wiz.sumCalibrated") : t("wiz.sumDefault")}`],
    [t("set.language"), LANGUAGE_OPTIONS.find((o) => o.value === s.language)?.label ?? ""],
    [t("set.textSize"), UI_SCALES.find((o) => o.value === s.uiScale)?.label ?? "M"],
    [t("set.fullscreen"), s.fullscreen ? t("wiz.on") : t("wiz.off")],
  ];
  return (
    <div className="wiz__done">
      <div className="wiz__hero wiz__hero--done" aria-hidden="true">
        <span className="wiz__heromic">
          <IconCheck />
        </span>
      </div>
      <div>
        <StepTitle n={7} eyebrowTone="gold" title={t("wiz.doneTitle")} lede={t("wiz.doneLede")} />
        <dl className="wiz__summary">
          {rows.map(([k, v]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
      </div>
    </div>
  );
}
