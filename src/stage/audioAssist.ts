/**
 * Stage audio assists (live singing only, never replays):
 * - auto-delay: per mic, estimate the real mic delay from the first ~30 s of singing and ramp the
 *   latency to it (toast + undo record for Settings);
 * - smart guide: lift the guide vocal while the singer is lost, back down when on pitch;
 * - tiny input level meter + clipping warning in the HUD corner.
 */
import type { Note } from "../chart/types";
import type { MicInput, PitchFrame } from "../audio/types";
import { AutoDelayTracker, rampValue, SmartGuide, getAudioPrefs, onAudioPrefs, setAutoDelayRecord, smartGuideOn, meterPos, type AudioPrefs } from "../audio";
import { t as tx } from "../i18n";

export interface AssistSinger {
  difficulty: string;
  notes: Note[];
  mic?: MicInput;
  /** simulated singer (demo): no auto-delay, no meter */
  simulated: boolean;
  /** recent on-pitch credit (for the smart guide) */
  onPitch(): boolean;
}

export interface AssistHost {
  toast(msg: string): void;
  /** the player's own guide level (0..1), or NaN when the song has no guide / it is muted */
  guideBase(): number;
  setGuide(level: number): void;
  songTitle: string;
}

const RAMP_SEC = 2.5;
const CLIP_TOAST_MS = 20_000;

interface SingerRt {
  s: AssistSinger;
  tracker: AutoDelayTracker | null;
  ramp: { from: number; to: number; t0: number; lastSet: number } | null;
  meter: HTMLDivElement | null;
  fill: HTMLDivElement | null;
  peak: HTMLDivElement | null;
  clipShown: boolean;
}

export class StageAudioAssist {
  private singers: SingerRt[] = [];
  private guide: SmartGuide | null = null;
  private lastGuide = NaN;
  private prefs: AudioPrefs = getAudioPrefs();
  private offPrefs: () => void;
  private pollWall = 0;
  private clipToastWall = -Infinity;
  private meters: HTMLDivElement;
  /** set when practice / slow-down / loops start: the song timeline is no longer 1:1 */
  frozen = false;
  /** diagnostics (dev / e2e) */
  readonly log: { kind: string; ms?: number; conf?: number; from?: number }[] = [];

  constructor(private hud: HTMLElement, private host: AssistHost) {
    this.meters = document.createElement("div");
    this.meters.className = "kst-levels";
    hud.appendChild(this.meters);
    this.offPrefs = onAudioPrefs((p) => {
      this.prefs = p;
      this.updateGuideMode();
    });
  }

  add(s: AssistSinger) {
    const live = !s.simulated && !!s.mic;
    const rt: SingerRt = { s, tracker: null, ramp: null, meter: null, fill: null, peak: null, clipShown: false };
    if (live && this.prefs.autoDelay) rt.tracker = new AutoDelayTracker(s.notes);
    if (live && s.mic?.levels) {
      const m = document.createElement("div");
      m.className = "kst-level";
      const bar = document.createElement("div");
      bar.className = "kst-level-bar";
      const fill = document.createElement("div");
      fill.className = "kst-level-fill";
      const peak = document.createElement("div");
      peak.className = "kst-level-peak";
      bar.append(fill, peak);
      const clip = document.createElement("span");
      clip.className = "kst-level-clip";
      clip.textContent = tx("stage.clip");
      m.append(bar, clip);
      this.meters.appendChild(m);
      rt.meter = m;
      rt.fill = fill;
      rt.peak = peak;
    }
    this.singers.push(rt);
    this.updateGuideMode();
  }

  get smartGuideActive(): boolean {
    return !!this.guide;
  }

  private updateGuideMode() {
    const on = this.singers.some((r) => smartGuideOn(this.prefs.smartGuide, r.s.difficulty));
    if (on && !this.guide) this.guide = new SmartGuide();
    if (!on && this.guide) {
      this.guide = null;
      const base = this.host.guideBase();
      if (Number.isFinite(base)) this.host.setGuide(base);
      this.lastGuide = NaN;
    }
  }

  /** a live pitch frame of singer i (before any practice pitch shift) */
  frame(i: number, f: PitchFrame) {
    const r = this.singers[i];
    if (!r?.tracker || this.frozen || r.ramp || !r.s.mic) return;
    r.tracker.push(f, r.s.mic.latencyMs);
  }

  /** seek / restart: frames collected so far no longer line up */
  restart() {
    for (const r of this.singers) r.tracker?.reset();
    this.guide?.reset();
  }

  tick(now: number, dt: number, playing: boolean) {
    const wall = performance.now();
    // auto-delay decisions (a few times per second)
    if (playing && !this.frozen && wall - this.pollWall > 250) {
      this.pollWall = wall;
      for (const r of this.singers) {
        const mic = r.s.mic;
        if (!r.tracker || r.tracker.done || !mic) continue;
        const d = r.tracker.poll(now, mic.latencyMs);
        if (!d) continue;
        this.log.push({ kind: d.action, ms: Math.round(d.estimate.delayMs), conf: Math.round(d.estimate.confidence * 100) / 100, from: mic.latencyMs });
        if (d.action === "apply" && this.prefs.autoDelay) r.ramp = { from: mic.latencyMs, to: d.delayMs, t0: wall, lastSet: 0 };
      }
    }
    // gradual application
    for (const r of this.singers) {
      const mic = r.s.mic;
      if (!r.ramp || !mic) continue;
      const el = (wall - r.ramp.t0) / 1000;
      if (el >= RAMP_SEC) {
        mic.latencyMs = r.ramp.to;
        setAutoDelayRecord({ deviceId: mic.deviceId, from: r.ramp.from, to: r.ramp.to, confidence: r.tracker?.last?.confidence ?? 0, at: Date.now(), song: this.host.songTitle });
        this.host.toast(tx("stage.delayAdjusted", { ms: r.ramp.to }));
        r.ramp = null;
      } else if (wall - r.ramp.lastSet > 100) {
        r.ramp.lastSet = wall;
        mic.latencyMs = Math.round(rampValue(r.ramp.from, r.ramp.to, el, RAMP_SEC));
      }
    }
    // smart guide
    const base = this.host.guideBase();
    if (this.guide && Number.isFinite(base)) {
      let inNote = false;
      let onPitch = false;
      if (playing) {
        for (const r of this.singers) {
          if (r.s.onPitch()) onPitch = true;
          if (activeNote(r.s.notes, now)) inNote = true;
        }
      }
      const lv = playing ? this.guide.update(dt, { inNote, onPitch }, base) : this.guide.level;
      if (Number.isFinite(lv) && !(Math.abs(lv - this.lastGuide) < 0.01)) {
        this.lastGuide = lv;
        this.host.setGuide(lv);
      }
    }
    // level meters
    for (const r of this.singers) {
      if (!r.meter || !r.s.mic?.levels) continue;
      const lv = r.s.mic.levels();
      r.fill!.style.transform = `scaleX(${meterPos(lv.rmsDb + 6).toFixed(3)})`;
      r.peak!.style.left = (meterPos(lv.peakDb) * 100).toFixed(1) + "%";
      if (lv.clipping !== r.clipShown) {
        r.clipShown = lv.clipping;
        r.meter.classList.toggle("kst-clipping", lv.clipping);
        if (lv.clipping && wall - this.clipToastWall > CLIP_TOAST_MS) {
          this.clipToastWall = wall;
          this.host.toast(tx("stage.clipping"));
        }
      }
      r.meter.classList.toggle("kst-boosted", lv.gainDb > 3);
    }
  }

  /** dev / e2e snapshot */
  debug() {
    return {
      log: this.log.slice(),
      singers: this.singers.map((r) => ({ latencyMs: r.s.mic?.latencyMs, collecting: !!r.tracker && !r.tracker.done, ramping: !!r.ramp, last: r.tracker?.last ? { ms: r.tracker.last.delayMs, conf: r.tracker.last.confidence, voiced: r.tracker.last.voiced, match: r.tracker.last.match, ok: r.tracker.last.ok } : null })),
      smartGuide: this.guide ? { helping: this.guide.helping, level: this.guide.level } : null,
    };
  }

  dispose() {
    this.offPrefs();
    // an unfinished ramp is rolled back (it was never confirmed with a toast / undo record)
    for (const r of this.singers) if (r.ramp && r.s.mic) r.s.mic.latencyMs = r.ramp.from;
    this.meters.remove();
  }
}

function activeNote(notes: Note[], t: number): boolean {
  let lo = 0;
  let hi = notes.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const m = (lo + hi) >> 1;
    if (notes[m].start <= t) (ans = m), (lo = m + 1);
    else hi = m - 1;
  }
  if (ans < 0) return false;
  const n = notes[ans];
  return n.kind !== "freestyle" && t <= n.start + n.duration;
}
