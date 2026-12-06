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

const STEPS = [
  { id: "welcome", label: "Welcome" },
  { id: "mic", label: "Mic" },
  { id: "pitch", label: "Mic check" },
  { id: "delay", label: "Delay" },
  { id: "display", label: "Display" },
  { id: "analyzer", label: "AI analyzer" },
  { id: "done", label: "Done" },
] as const;

/** First-run setup: name, mic, live pitch check, delay calibration, screen size, analyzer. */
export function SetupWizard() {
  const s = useSettings();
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
    const t = setTimeout(() => panelRef.current && focusFirst(panelRef.current.closest(".wiz") as HTMLElement), 40);
    return () => clearTimeout(t);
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
        <ol className="wiz__steps" aria-label="Setup steps">
          {STEPS.map((st, i) => (
            <li key={st.id} className={cx("wiz__step", i === step && "is-active", i < step && "is-done")} aria-current={i === step ? "step" : undefined}>
              <span className="wiz__dot">{i < step ? <IconCheck /> : i + 1}</span>
              <span className="wiz__steplabel">{st.label}</span>
            </li>
          ))}
        </ol>
        <Button size="sm" variant="ghost" onClick={finish} data-nav-skip="" className={cx("wiz__skip", step === last && "is-hidden")}>
          {rerun ? "Close setup" : "Skip setup"}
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
              Back
            </Button>
          )}
        </div>
        <div className="keyhints wiz__keys" aria-hidden="true">
          <span>
            <Kbd>&larr;</Kbd>
            <Kbd>&rarr;</Kbd>
            <Kbd>&uarr;</Kbd>
            <Kbd>&darr;</Kbd> move
          </span>
          <span>
            <Kbd>Enter</Kbd> select
          </span>
          <span>
            <Kbd>Esc</Kbd> back
          </span>
        </div>
        <div className="wiz__footside wiz__footside--end">
          <Button size="xl" variant="primary" onClick={next} autoFocusNav={id !== "welcome" && id !== "delay"} className="wiz__next">
            {id === "welcome" ? "Let's go" : id === "done" ? "Start singing" : id === "analyzer" ? "Next (or skip)" : "Next"}
          </Button>
        </div>
      </footer>
    </div>
  );
}

function StepTitle({ n, title, lede, eyebrowTone }: { n: number; title: ReactNode; lede?: ReactNode; eyebrowTone?: "p1" | "gold" }) {
  return (
    <div className="wiz__title">
      <span className={cx("eyebrow", eyebrowTone && `eyebrow--${eyebrowTone}`)}>
        Step {n} of {STEPS.length}
      </span>
      <h1 id="wiz-title">{title}</h1>
      {lede && <p className="lede">{lede}</p>}
    </div>
  );
}

/* ---------- 1. Welcome ---------- */
function WelcomeStep({ onEnter }: { onEnter: () => void }) {
  const s = useSettings();
  const [name, setName] = useState(s.playerName === "Singer 1" ? "" : s.playerName);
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
              Welcome to <span className="wiz__brand">KaraOKEY</span>
            </>
          }
          lede="Two minutes of setup and the party is ready: we'll check the mic, hear your voice, measure the speaker delay and size everything for the TV."
        />
        <div className="wiz__name">
          <Field
            label="What should we call you?"
            placeholder="Your name"
            maxLength={24}
            value={name}
            autoFocus
            data-autofocus=""
            onChange={(e) => {
              setName(e.target.value);
              useSettings.getState().set("playerName", e.target.value.trim() || "Singer 1");
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                onEnter();
              }
            }}
            hint="Used as singer 1 on the scoreboard. Press Enter to continue."
          />
        </div>
      </div>
    </div>
  );
}

/* ---------- 2. Mic ---------- */
function MicStep() {
  const s = useSettings();
  const stream = useMicStream(s.micDeviceId, s.micChannel);
  return (
    <>
      <StepTitle n={2} title="Pick your mic" lede="Plug in the USB mic, pick it below and say something. The bar should jump when you talk." />
      <Card className="wiz__card">
        <MicPicker />
        <MicMeter stream={stream} />
      </Card>
      <p className="muted wiz__note">
        A single USB mic uses <b>Left / mono</b>. Two singers on one stereo interface: singer 1 on Left, singer 2 on Right. This mic and
        channel become the default for every player.
      </p>
    </>
  );
}

/* ---------- 3. Mic check (pitch) ---------- */
function PitchStep() {
  return (
    <>
      <StepTitle
        n={3}
        title="Sing me a note"
        lede="Hum or sing any note and hold it. The big letter is the note we hear; keep the needle in the green to score perfect."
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
      const t = setTimeout(() => cardRef.current && focusFirst(cardRef.current), 30);
      return () => clearTimeout(t);
    }
  }, [busy, failed]);

  const save = (ms: number, how: string) => {
    const rounded = Math.round(ms / 10) * 10;
    s.setLatency(s.micDeviceId, rounded);
    setMsg({ tone: "ok", text: `${how}: ${Math.round(ms)} ms. Saved ${rounded} ms for this mic.` });
    setFailed(false);
    toast(`Mic delay set to ${rounded} ms`, "ok");
  };

  const beeps = async () => {
    setBusy("beeps");
    setMsg(null);
    try {
      const ms = await getAudioEngine().calibrateLatency(s.micDeviceId);
      if (ms == null) {
        setFailed(true);
        setMsg({ tone: "warn", text: "Couldn't hear the beeps. Turn the TV up and hold the mic near a speaker, or try the clap test." });
      } else save(ms, "Measured");
    } catch (e) {
      setFailed(true);
      setMsg({ tone: "warn", text: "Calibration failed: " + String((e as Error)?.message ?? e) });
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
      if (ms == null) setMsg({ tone: "warn", text: "Not enough claps heard. Clap louder, right on each high click, or set the delay by hand." });
      else save(ms, "Clap test");
    } catch (e) {
      setMsg({ tone: "warn", text: "Clap test failed: " + String((e as Error)?.message ?? e) });
    } finally {
      setBusy(null);
      setBeat(null);
    }
  };

  return (
    <>
      <StepTitle
        n={4}
        title="Line up the speaker delay"
        lede="The TV and USB mic add a small delay. We play a few beeps through the TV and listen with the mic, so perfect timing scores perfect."
      />
      <div className="wiz__delay">
        <div className="k-card wiz__card wiz__delaycard" ref={cardRef}>
          <div className="wiz__delaybig">
            <span className="wiz__delayms">{latency}</span>
            <span className="wiz__delayunit">ms</span>
            <Badge tone={calibrated ? "ok" : "amber"}>{calibrated ? "Calibrated" : `Default ${DEFAULT_LATENCY_MS} ms`}</Badge>
          </div>
          {busy === "clap" && beat != null ? (
            <ClapBeat beat={beat} />
          ) : (
            <ol className="wiz__how">
              <li>Turn the TV to party volume.</li>
              <li>Hold the mic about an arm's length from the speaker.</li>
              <li>Stay quiet while the beeps play (about 5 seconds).</li>
            </ol>
          )}
          <div className="row">
            <Button variant="cyan" size="lg" icon={<IconWave />} disabled={!!busy} onClick={beeps} autoFocusNav={!failed}>
              {busy === "beeps" ? "Listening..." : calibrated ? "Measure again" : "Play beeps"}
            </Button>
            <Button size="lg" variant={failed ? "gold" : "secondary"} disabled={!!busy} onClick={clap} autoFocusNav={failed}>
              {busy === "clap" ? "Clap along..." : "Clap test instead"}
            </Button>
          </div>
          {msg && (
            <div className={cx("wiz__msg", `wiz__msg--${msg.tone}`)} role="status">
              {msg.text}
            </div>
          )}
        </div>
        <Card className="wiz__card">
          <h2 className="section-title">Fine-tune by hand</h2>
          <Slider
            label="Mic delay"
            value={latency}
            min={0}
            max={600}
            step={10}
            format={(v) => `${v} ms`}
            onChange={(v) => s.setLatency(s.micDeviceId, v)}
          />
          <p className="muted">
            Use <Kbd>&larr;</Kbd> <Kbd>&rarr;</Kbd> on the slider for 10 ms steps. If notes score <b>late</b> while you sing on time, raise it.
            Clap test: after four low clicks, clap exactly on each of the {CLAP_BEATS} high clicks.
          </p>
        </Card>
      </div>
    </>
  );
}

function ClapBeat({ beat }: { beat: number }) {
  const countIn = beat <= 0;
  return (
    <div className="wiz__clap" aria-live="polite">
      <span key={beat} className={cx("wiz__clapdot", countIn ? "is-count" : "is-clap")}>
        {beat < -CLAP_COUNT_IN ? "" : countIn ? CLAP_COUNT_IN + beat + 1 : beat}
      </span>
      <span className="wiz__claptext">{beat < -CLAP_COUNT_IN ? "Get ready..." : countIn ? "Listen to the count-in..." : "Clap on every click!"}</span>
    </div>
  );
}

/* ---------- 5. Display ---------- */
function DisplayStep() {
  const s = useSettings();
  return (
    <>
      <StepTitle n={5} title="Size it for the sofa" lede="Pick how big menus and text look on the TV. It changes live; the lyrics on the sing screen size themselves." />
      <div className="wiz__display">
        <Card className="wiz__card">
          <div className="k-field">
            <span className="k-field__label">Text size</span>
            <Tabs<UiScale>
              label="Text size"
              size="lg"
              value={s.uiScale}
              onChange={(v) => s.set("uiScale", v)}
              options={UI_SCALES.map((o) => ({ value: o.value, label: o.label }))}
            />
            <small className="k-field__hint">{UI_SCALES.find((o) => o.value === s.uiScale)?.hint}. Change it any time in Settings.</small>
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
        <Card className="wiz__card wiz__sample" aria-hidden="true">
          <span className="eyebrow">Preview</span>
          <div className="wiz__samplesong">
            <span className="wiz__samplecover">
              <IconLibrary />
            </span>
            <div>
              <b>Song title</b>
              <div className="muted">Artist name · 3:24</div>
            </div>
          </div>
          <p className="wiz__sampletext">Can you read this from the sofa? If not, go one size up.</p>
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
      toast("AI analyzer is ready", "ok");
    } catch (e) {
      setLog((l) => [...l, "ERROR: " + String((e as Error)?.message ?? e)]);
      toast("Analyzer setup failed", "error");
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
        title="Turn any song into karaoke"
        lede="The AI analyzer splits the vocals, times every word and charts the melody, all on this computer. Optional: UltraStar songs work without it."
      />
      <div className="wiz__display">
        <Card className="wiz__card" glow={status?.installed ? undefined : "gold"}>
          <div className="row">
            <h2 className="section-title grow">
              <IconSparkle /> AI analyzer
            </h2>
            {status == null ? (
              <Badge>Checking</Badge>
            ) : status.installed ? (
              <Badge tone="ok">Ready{status.device ? ` · ${status.device.toUpperCase()}` : ""}</Badge>
            ) : desktop ? (
              <Badge tone="amber">Not set up</Badge>
            ) : (
              <Badge>Desktop app only</Badge>
            )}
          </div>
          <p className="muted">
            {status?.installed
              ? "All set. Add songs from Suno links or audio files in Add songs."
              : desktop
                ? "One-time download of Python and the AI models (a few GB). You can keep going while it installs, or skip and do it later from Add songs."
                : "This preview runs in a browser, so the analyzer isn't available here. Install the desktop app to import new songs."}
          </p>
          {desktop && (
            <Button variant={status?.installed ? "secondary" : "gold"} size="lg" icon={<IconSparkle />} disabled={busy} onClick={setup} autoFocusNav={!status?.installed}>
              {busy ? "Setting up..." : status?.installed ? "Repair / update" : "Set up AI analyzer"}
            </Button>
          )}
          {busy && <ProgressBar value={0} indeterminate tone="gold" label="Analyzer setup" />}
          {log.length > 0 && (
            <pre className="wiz__log" ref={logRef} tabIndex={0} aria-label="Setup log">
              {log.join("\n")}
            </pre>
          )}
        </Card>
        <Card className="wiz__card">
          <h2 className="section-title">
            <IconLink /> Suno songs (optional)
          </h2>
          <Field
            label="Suno token"
            type="password"
            autoComplete="off"
            spellCheck={false}
            placeholder="Paste the __session cookie value"
            value={s.sunoToken}
            onChange={(e) => s.set("sunoToken", e.target.value.trim())}
          />
          <p className="muted wiz__small">
            Log in at suno.com, press <Kbd>F12</Kbd> &rsaquo; Application &rsaquo; Cookies &rsaquo; suno.com and copy the{" "}
            <code>__session</code> value. Suno needs it to hand over the audio and its word timing. It expires in about an hour; paste{" "}
            <code>__client=</code> plus the <code>__client</code> cookie for a long-lived login. Stored only on this computer.
          </p>
        </Card>
      </div>
    </>
  );
}

/* ---------- 7. Done ---------- */
function DoneStep() {
  const s = useSettings();
  const { mics } = useMics();
  const mic = s.micDeviceId ? (mics.find((m) => m.deviceId === s.micDeviceId)?.label ?? "Selected mic") : "System default mic";
  const calibrated = s.micLatency[s.micDeviceId ?? "default"] != null;
  const rows: [string, ReactNode][] = [
    ["Singer", s.playerName || "Singer 1"],
    ["Mic", `${mic} · ${s.micChannel === 1 ? "Right" : "Left / mono"}`],
    ["Delay", `${s.latencyFor(s.micDeviceId)} ms${calibrated ? " (calibrated)" : " (default)"}`],
    ["Text size", UI_SCALES.find((o) => o.value === s.uiScale)?.label ?? "M"],
    ["Fullscreen", s.fullscreen ? "On" : "Off"],
  ];
  return (
    <div className="wiz__done">
      <div className="wiz__hero wiz__hero--done" aria-hidden="true">
        <span className="wiz__heromic">
          <IconCheck />
        </span>
      </div>
      <div>
        <StepTitle n={7} eyebrowTone="gold" title="You're ready to sing" lede="Everything is saved on this computer. Change any of it later in Settings, or run this setup again." />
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
