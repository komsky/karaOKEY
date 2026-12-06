/**
 * StageEngine: owns the sing session (audio player, mics, scorers) and draws the screen on a
 * requestAnimationFrame loop OUTSIDE React. Canvas2D for the highway/particles, imperative DOM for
 * lyrics + HUD (crisp text at any resolution). React only mounts the root and the pause menu.
 */
import type { Line, Note, SongEntry, Track } from "../chart/types";
import type { MicInput, OverlayTrack, PitchFrame, Player, VoiceRecorder } from "../audio/types";
import { DIFFICULTY_TOLERANCE, type LineResult, type Scorer } from "../score/types";
import type { NoteWindow, PlayerSetup, StageProgress, StageResult } from "./types";
import { CapsuleSprite, makeDot, makeSparkle, rgba, mix } from "./gfx";
import { createDemoMic, createScorer, getAudioEngine, noteWeight, platform } from "./deps";
import { createClockPlayer } from "./clockPlayer";
import { BeatTracker, coverColors, deriveTheme, type Theme } from "./theme";
import { ThemeBackground } from "./themeBg";
import { VideoBackground, videoGap } from "./videoBg";
import { clearPerformance, setLastPerformance, voiceBuffer, voiceOf, type Performance } from "./replay";
import { t as tx, fmtNumber, type MsgKey } from "../i18n";
import { StageAudioAssist } from "./audioAssist";
import { hasStageObservers, stageEnded, stageStarted, stageUpdate } from "./observer";
import { getAudioPrefs, fxActive, fxConfigOf } from "../audio";

/** Replay mode: re-render a recorded performance (no mics, no scores saved). */
export interface ReplaySpec {
  perf: Performance;
  /** song-time window */
  from: number;
  to: number;
  /** the window finished (or the song ended) */
  onEnd?(): void;
}

export type Phase = "loading" | "countdown" | "playing" | "paused" | "outro" | "done";

export interface EngineCallbacks {
  onPhase(p: Phase): void;
  onFinish(results: StageResult[]): void;
  onToast(msg: string): void;
  /** practice state changed (for the pause menu labels) */
  onPractice?(s: PracticeState): void;
  /** live score snapshots for party overlays (see SingScreenProps.onProgress) */
  onProgress?(p: StageProgress): void;
}

export interface PracticeState {
  practice: boolean;
  loop: boolean;
  /** playback rate: 1, 0.75 or 0.5 (the requested rate; see `preparing`) */
  rate: number;
  /** a pitch-preserving slow version for `rate` is being prepared (progress 0..1); audio still runs at the old rate */
  preparing?: number;
}

export const PRACTICE_RATES = [1, 0.75, 0.5];

const GOLD = "#FFC53D";
const GOLD_CHECK_DELAY = 0.12; // s after a golden note ends before its celebration (let late frames land)
const COUNTDOWN_SEC = 3;
const END_CARD_MS = 2600;
const AHEAD_SEC = 3.6;
const PLAYHEAD = 0.22; // fraction of highway width
const TRAIL_CAP = 512;
const LEADIN_STEP = 0.7; // seconds per lead-in dot

interface Rect { x: number; y: number; w: number; h: number }

interface Syl { el: HTMLSpanElement; hi: HTMLSpanElement; note: Note; lastP: number; active: boolean }

interface Lane {
  idx: number;
  trackIndex: number;
  track: Track;
  lines: Line[];
  notes: Note[];
  players: PRt[];
  color: string;
  hw: Rect;
  bh: number;
  pps: number;
  center: number;
  span: number;
  rangeInit: boolean;
  // lyrics DOM
  lyr: HTMLDivElement;
  cur: HTMLDivElement;
  next: HTMLDivElement;
  dots: HTMLDivElement;
  curLine: number;
  syls: Syl[];
  dotsShown: number;
  baseFont: number;
  sprites: Map<string, CapsuleSprite>;
  /** per-layout render cache (rebuilt by layout(); the frame loop allocates nothing for these) */
  gx: LaneGfx | null;
  /** points per weighted second (same formula as the scorer: 9000 / sum(weight * duration)) */
  ppu: number;
}

/** cached gradients / sprites / dash patterns of a lane (see Lane.gx) */
interface LaneGfx {
  panel: CanvasGradient;
  past: CanvasGradient;
  head: CanvasGradient;
  stroke: string;
  lineDash: number[];
  freeDash: number[];
  bar: CapsuleSprite;
  barGold: CapsuleSprite;
}
const NO_DASH: number[] = [];

interface PRt {
  setup: PlayerSetup;
  idx: number;
  color: string;
  lane: Lane;
  slot: number;
  scorer: Scorer;
  mic?: MicInput;
  unsub?: () => void;
  hits: Map<Note, number[]>;
  tT: Float64Array;
  tM: Float32Array;
  tC: Float32Array;
  tHead: number;
  tLen: number;
  prevT: number;
  lastWall: number;
  lastMidi: number;
  lastCredit: number;
  curY: number;
  curA: number;
  card: HTMLDivElement;
  scoreEl: HTMLDivElement;
  comboEl: HTMLSpanElement;
  popup: HTMLDivElement;
  shown: number;
  shownInt: number;
  lastCombo: number;
  dot: HTMLCanvasElement | null;
  goldEmit: number;
  /** trail colours (on-pitch core / off-pitch core) and hit-fill sprites (cached per layout) */
  trailHi: string;
  trailLo: string;
  fill: CapsuleSprite | null;
  fillGold: CapsuleSprite | null;
  /** pitch coaching: signed folded error (semitones) of the latest voiced in-note frame, smoothed */
  coachErr: number;
  coachEma: number;
  coachWall: number;
  coachA: number;
  coachDir: number;
  coachTol: number;
  /** performance recording: raw voice + every pitch frame of this run (replays) */
  rec?: VoiceRecorder;
  frames: PitchFrame[];
  /** replay mode: next recorded frame to feed */
  replayIdx: number;
  /** recent in-note credit (EMA, ~1.5 s) for the crowd meter */
  credEma: number;
  /** golden notes of the lane, by end time, and the next one to check for a celebration */
  golds: Note[];
  goldIdx: number;
}

/** short-lived canvas effects: gold shockwave rings and score pops */
interface Floater { kind: "ring" | "text"; x: number; y: number; life: number; max: number; text: string; size: number; color: string }

interface Particle { x: number; y: number; vx: number; vy: number; life: number; max: number; size: number; img: HTMLCanvasElement; spin: number }

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, parent?: HTMLElement, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  e.className = cls;
  if (text !== undefined) e.textContent = text;
  parent?.appendChild(e);
  return e;
}

const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);
const sylText = (t: string) => t.replace(/~/g, "");

export function isDemoUrl(): boolean {
  try {
    return new URLSearchParams(location.search).has("demo");
  } catch {
    return false;
  }
}

/** dev/e2e: harness with a real (fake-capture) mic aligned to the song, see devMicAlign */
function devAudioUrl(): boolean {
  try {
    return new URLSearchParams(location.search).has("micAlign");
  } catch {
    return false;
  }
}

function shiftFrame(f: PitchFrame, semis: number): PitchFrame {
  if (!(f.hz > 0) || !Number.isFinite(f.midi)) return f;
  return { ...f, midi: f.midi + semis, hz: f.hz * Math.pow(2, semis / 12) };
}

/** dev: `?transpose=-0.8&noise=40` (or `transpose2=` for player 2) makes the demo singer flat/sharp */
function demoSingerOpts(idx: number): { transpose?: number; noiseCents?: number } {
  try {
    const q = new URLSearchParams(location.search);
    const tr = q.get(idx ? "transpose2" : "transpose");
    const nz = q.get("noise");
    const o: { transpose?: number; noiseCents?: number } = {};
    if (tr !== null && Number.isFinite(+tr)) o.transpose = +tr;
    if (nz !== null && Number.isFinite(+nz)) o.noiseCents = +nz;
    return o;
  } catch {
    return {};
  }
}

export class StageEngine {
  phase: Phase = "loading";
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private hud: HTMLDivElement;
  private bgGlow: HTMLDivElement;
  private progressFill: HTMLDivElement;
  private intro: HTMLDivElement;
  private countdownEl: HTMLDivElement;
  private skipHint: HTMLDivElement;
  private lanes: Lane[] = [];
  private prts: PRt[] = [];
  private player: Player | null = null;
  private raf = 0;
  private W = 0;
  private H = 0;
  private dpr = 1;
  private vmin = 10;
  private countdownEnd = 0;
  private endTime = 0;
  private lastNoteEnd = 0;
  private firstNote = 0;
  private lastFrameWall = 0;
  private energy = 0;
  /** crowd/hype meter 0..1 and its "Perfect line!" burst 0..1 */
  private crowd = 0;
  private crowdBurst = 0;
  private meter: Rect = { x: 0, y: 0, w: 0, h: 0 };
  private meterGrad: CanvasGradient | null = null;
  private meterLabel!: HTMLDivElement;
  private particles: Particle[] = [];
  private floaters: Floater[] = [];
  private ambient: { x: number; y: number; s: number; v: number; a: number; ph: number; img: number }[] = [];
  private ambientImgs: HTMLCanvasElement[] = [];
  private sparkle: HTMLCanvasElement | null = null;
  private goldDot: HTMLCanvasElement | null = null;
  private ro: ResizeObserver;
  private disposed = false;
  private guide = 0.25;
  private guideMuted = false;
  private hasGuide = false;
  private progressShown = -1;
  private fpsAcc = { n: 0, t: 0, fps: 0, worst: 0 };
  private jsAcc = 0;
  private jsMax = 0;
  private outroTimer = 0;
  private lastCountdownText = "";
  private glowShown = -1;
  // practice mode
  private practice = false;
  private practiceUsed = false;
  private loop: { line: number; start: number; end: number } | null = null;
  private rate = 1;
  /** rate the player is actually running at (differs from `rate` while a slow version is prepared) */
  private appliedRate = 1;
  private rateReq = 0;
  private preparing: number | null = null;
  /** semitones the heard music is shifted by the rate change (0 when pitch is preserved / silent) */
  private pitchShift = 0;
  private realAudio = false;
  private practiceEl!: HTMLDivElement;
  private practiceKey = "";
  /** party blind rounds: hide note bars (see SingScreenProps.hideNotes) */
  hideNotes: boolean | NoteWindow[] = false;
  private lastProgressWall = 0;
  /** session id for app-wide stage observers (./observer.ts); 0 = not reported (replays) */
  private obsSession = 0;
  // theme + beat-reactive background
  private theme: Theme;
  private themeBg: ThemeBackground;
  private analyserNode: AnalyserNode | null = null;
  private fftBuf: Uint8Array<ArrayBuffer> | null = null;
  private beat = new BeatTracker();
  private bgEl: HTMLDivElement;
  private themeMode: "auto" | "classic";
  /** song background video (only while it actually plays frames) */
  private video: VideoBackground | null = null;
  private videoOn = false;
  /** replay mode (see ReplaySpec) */
  private replay: ReplaySpec | null = null;
  /** auto-delay, smart guide, level meters (live songs only) */
  private assist: StageAudioAssist | null = null;
  /** replay diagnostics (e2e): frames fed to the stage, voice overlays scheduled */
  replayStats = { fed: 0, voices: 0, overlaySources: 0, voicePeak: 0 };

  constructor(
    private root: HTMLElement,
    private entry: SongEntry,
    private setups: PlayerSetup[],
    private demo: boolean,
    private cb: EngineCallbacks,
    opts: { practice?: boolean; theme?: "auto" | "classic"; replay?: ReplaySpec } = {},
  ) {
    root.classList.add("kst-root");
    this.replay = opts.replay ?? null;
    // app-wide observers (sing along on phones); replays are not live
    if (!this.replay) this.obsSession = stageStarted(entry, setups);
    if (this.replay) root.classList.add("kst-replay");
    // a new live song replaces the previous in-memory recording
    else clearPerformance();
    // background layers
    const bg = (this.bgEl = el("div", "kst-bg", root));
    this.themeMode = opts.theme === "classic" ? "classic" : "auto";
    if (entry.coverUrl) {
      const img = el("img", "kst-cover", bg) as HTMLImageElement;
      img.src = entry.coverUrl;
      img.alt = "";
    }
    el("div", "kst-blob kst-blob-a", bg);
    el("div", "kst-blob kst-blob-b", bg);
    this.bgGlow = el("div", "kst-bg-glow", bg);
    // per-song theme: style from tags now, cover colours when the image is decoded
    const classic = opts.theme === "classic";
    const tags = [entry.meta?.styleTags, entry.song.header.genre].filter(Boolean).join(", ");
    this.theme = deriveTheme(tags, [], classic);
    this.themeBg = new ThemeBackground(this.theme, bg, this.bgGlow);
    this.applyTheme(this.theme);
    if (!classic && entry.coverUrl) {
      void coverColors(entry.coverUrl).then((sw) => {
        if (!this.disposed && sw.length) this.applyTheme(deriveTheme(tags, sw));
      });
    }
    el("div", "kst-vignette", bg);
    this.canvas = el("canvas", "kst-canvas", root);
    this.ctx = this.canvas.getContext("2d", { alpha: true })!;
    this.hud = el("div", "kst-hud", root);

    this.buildLanes();
    this.buildHud();
    const prog = el("div", "kst-progress", this.hud);
    this.progressFill = el("div", "kst-progress-fill", prog);
    this.skipHint = el("div", "kst-skip", this.hud, tx("stage.skip"));
    this.meterLabel = el("div", "kst-meter-label", this.hud, tx("stage.crowd"));
    this.practiceEl = el("div", "kst-practice", this.hud);
    if (opts.practice) {
      this.practice = this.practiceUsed = true;
      root.classList.add("kst-practicing");
    }
    this.intro = this.buildIntro();
    // countdown lives inside the intro card
    const cdWrap = el("div", "kst-intro-cdwrap", this.intro.querySelector(".kst-intro-text") as HTMLElement);
    el("span", "kst-intro-cdlabel", cdWrap, tx("stage.getReady"));
    this.countdownEl = el("div", "kst-countdown", cdWrap);

    this.ro = new ResizeObserver(() => this.layout());
    this.ro.observe(root);
    this.layout();
    this.raf = requestAnimationFrame(this.frame);
    if (this.replay) (window as any).__kstReplay = this;
    else if (demo || devAudioUrl()) (window as any).__kstEngine = this;
  }

  private applyTheme(t: Theme) {
    this.theme = t;
    this.themeBg.setTheme(t);
    const r = this.root;
    for (const c of [...r.classList]) if (c.startsWith("kst-theme-")) r.classList.remove(c);
    r.classList.add(`kst-theme-${t.style}`);
    r.classList.toggle("kst-themed", t.style !== "classic");
    r.classList.toggle("kst-hc", t.bright);
    r.style.setProperty("--kst-a0", t.accents[0]);
    r.style.setProperty("--kst-a1", t.accents[1]);
    r.style.setProperty("--kst-a2", t.accents[2]);
    r.style.setProperty("--kst-base", t.base);
    r.dataset.theme = t.style;
    for (const l of this.lanes) l.gx = null; // panel colours
    if (this.W) this.makeAmbient();
  }

  private makeAmbient() {
    const a = this.theme.accents;
    this.ambientImgs = [a[0], a[1], a[2], "#FFC53D"].map((c) => makeDot(c, this.vmin * 1.4, this.dpr, 0.05));
  }

  /** backing-track energy -> level (0..1, smoothed) and beat pulse (0..1, decaying) */
  private updateBeat(dt: number) {
    const an = this.phase === "playing" ? this.analyserNode : null;
    if (!an) return this.beat.idle(dt);
    if (!this.fftBuf || this.fftBuf.length !== an.frequencyBinCount) this.fftBuf = new Uint8Array(an.frequencyBinCount);
    an.getByteFrequencyData(this.fftBuf);
    // bass band: bins 1..5 (~90-560 Hz at 48 kHz / 512)
    let s = 0;
    for (let i = 1; i <= 5; i++) s += this.fftBuf[i];
    this.beat.push(s / (5 * 255), dt, performance.now());
  }

  /**
   * dev/e2e (`?micAlign`): start the song in step with a looping fake-capture file
   * (`--use-file-for-fake-audio-capture`), so song time = file time. A file with the vocals placed
   * N ms after the chart then measures exactly as an N ms mic delay.
   */
  private devMicAlign(): number | null {
    let q: URLSearchParams;
    try {
      q = new URLSearchParams(location.search);
    } catch {
      return null;
    }
    if (!q.has("micAlign") || this.demo) return null;
    const c0 = (this.prts[0]?.mic as { firstSampleCtx?: number } | undefined)?.firstSampleCtx;
    if (!(typeof c0 === "number" && Number.isFinite(c0))) return null;
    const ctx = getAudioEngine().ctx as AudioContext & { outputLatency?: number };
    // the silent clock player does not subtract output latency, the frame timestamps add it back
    const outLat = this.realAudio ? 0 : (ctx.outputLatency || 0) || ctx.baseLatency || 0;
    const len = Number(q.get("micAlign")) || Infinity;
    const pos = ((ctx.currentTime - c0) % len) - outLat;
    (window as any).__kstMicAlign = { c0, pos, outLat };
    return Math.max(0, pos);
  }

  /** dev/e2e: auto-delay / smart guide / mic latency snapshot */
  devAudio() {
    return { ...(this.assist?.debug() ?? {}), mics: this.prts.map((p) => ({ deviceId: p.mic?.deviceId, latencyMs: p.mic?.latencyMs, levels: p.mic?.levels?.() })) };
  }

  /** dev/e2e: set every mic's latency (ms) */
  devSetLatency(ms: number) {
    for (const p of this.prts) if (p.mic) p.mic.latencyMs = ms;
  }

  /** dev/demo: jump to a song time */
  devSeek(t: number) {
    this.player?.seek(t);
    this.assist?.restart();
    for (const p of this.prts) (p.tLen = 0), (p.prevT = NaN);
  }

  // ---------------------------------------------------------------- setup
  private buildLanes() {
    const song = this.entry.song;
    const order: number[] = [];
    for (const p of this.setups) {
      const ti = clamp(p.trackIndex, 0, song.tracks.length - 1);
      if (!order.includes(ti)) order.push(ti);
    }
    if (!order.length) order.push(0);
    this.lanes = order.slice(0, 2).map((ti, idx) => {
      const track = song.tracks[ti];
      const notes = track.lines.flatMap((l) => l.notes).sort((a, b) => a.start - b.start);
      const lyr = el("div", "kst-lyrics", this.hud);
      const dots = el("div", "kst-dots", lyr);
      const cur = el("div", "kst-line kst-cur", lyr);
      const next = el("div", "kst-line kst-next", lyr);
      return {
        idx, trackIndex: ti, track, lines: track.lines, notes, players: [], color: "#B8B0E0",
        hw: { x: 0, y: 0, w: 1, h: 1 }, bh: 10, pps: 100, center: 64, span: 14, rangeInit: false,
        lyr, cur, next, dots, curLine: -2, syls: [], dotsShown: -1, baseFont: 0, sprites: new Map(), gx: null, ppu: 0,
      } as Lane;
    });
    for (const l of this.lanes) {
      let tw = 0;
      for (const n of l.notes) tw += noteWeight(n) * Math.max(0, n.duration);
      l.ppu = tw > 0 ? 9000 / tw : 0;
      const last = l.notes[l.notes.length - 1];
      if (last) this.lastNoteEnd = Math.max(this.lastNoteEnd, last.start + last.duration);
    }
    this.firstNote = Math.min(...this.lanes.map((l) => l.notes[0]?.start ?? 0));
  }

  private buildHud() {
    const ti = (p: PlayerSetup) => clamp(p.trackIndex, 0, this.entry.song.tracks.length - 1);
    this.setups.forEach((setup, i) => {
      const lane = this.lanes.find((l) => l.trackIndex === ti(setup)) ?? this.lanes[0];
      const card = el("div", `kst-card kst-card-${i % 2 ? "r" : "l"}`, this.hud);
      card.style.setProperty("--pc", setup.color);
      el("div", "kst-card-name", card, `${setup.name}`);
      const scoreEl = el("div", "kst-card-score", card, "0");
      const meta = el("div", "kst-card-meta", card);
      el("span", "kst-card-diff", meta, tx(`diff.${setup.difficulty}` as MsgKey));
      const comboEl = el("span", "kst-combo", meta, "");
      const popup = el("div", "kst-popup", this.hud);
      popup.style.setProperty("--pc", setup.color);
      const prt: PRt = {
        setup, idx: i, color: setup.color, lane, slot: lane.players.length, scorer: null as any,
        hits: new Map(), tT: new Float64Array(TRAIL_CAP), tM: new Float32Array(TRAIL_CAP), tC: new Float32Array(TRAIL_CAP),
        tHead: 0, tLen: 0, prevT: NaN, lastWall: 0, lastMidi: NaN, lastCredit: 0, curY: NaN, curA: 0,
        card, scoreEl, comboEl, popup, shown: 0, shownInt: -1, lastCombo: 0, dot: null, goldEmit: 0,
        trailHi: mix(setup.color, "#FFFFFF", 0.55), trailLo: rgba(setup.color, 0.75), fill: null, fillGold: null,
        credEma: 0, golds: [], goldIdx: 0, coachErr: 0, coachEma: 0, coachWall: 0, coachA: 0, coachDir: 0,
        coachTol: (DIFFICULTY_TOLERANCE[setup.difficulty] ?? DIFFICULTY_TOLERANCE.normal).full,
        frames: [], replayIdx: 0,
      };
      prt.golds = lane.notes.filter((n) => n.kind === "golden" || n.kind === "rapGolden").sort((a, b) => a.start + a.duration - (b.start + b.duration));
      lane.players.push(prt);
      this.prts.push(prt);
    });
    for (const l of this.lanes) {
      l.color = l.players.length === 1 ? l.players[0].color : l.players.length ? "#C9BEFF" : "#C9BEFF";
      l.lyr.style.setProperty("--pc", l.players.length === 1 ? l.players[0].color : "#FFFFFF");
      l.lyr.classList.toggle("kst-duel", l.players.length > 1);
    }
    // song info pill (top center)
    const h = this.entry.song.header;
    const info = el("div", "kst-info", this.hud);
    el("span", "kst-info-title", info, h.title);
    el("span", "kst-info-artist", info, h.artist);
  }

  private buildIntro(): HTMLDivElement {
    const h = this.entry.song.header;
    const intro = el("div", "kst-intro", this.hud);
    const inner = el("div", "kst-intro-inner", intro);
    const art = el("div", "kst-intro-art", inner);
    if (this.entry.coverUrl) {
      const img = el("img", "", art) as HTMLImageElement;
      img.src = this.entry.coverUrl;
      img.alt = "";
    } else {
      art.textContent = (h.title || "?").trim().charAt(0).toUpperCase();
    }
    const txt = el("div", "kst-intro-text", inner);
    el("div", "kst-intro-title", txt, h.title);
    el("div", "kst-intro-artist", txt, h.artist);
    const who = el("div", "kst-intro-who", txt);
    this.setups.forEach((p, i) => {
      if (i) el("span", "kst-intro-vs", who, this.lanes.length > 1 ? "&" : tx("common.vs"));
      const s = el("span", "kst-intro-player", who, p.name);
      s.style.setProperty("--pc", p.color);
      el("span", "kst-intro-diff", s, tx(`diff.${p.difficulty}` as MsgKey));
    });
    return intro;
  }

  /** async part: load modules, audio, mics, scorers; then countdown */
  async start() {
    try {
      for (const p of this.prts) p.scorer = createScorer(this.entry.song, p.lane.trackIndex, p.setup.difficulty);

      const h = this.entry.song.header;
      let player: Player | null = null;
      if (h.audio || h.instrumental) {
        try {
          const eng = getAudioEngine();
          player = eng.createPlayer();
          const url = async (rel: string) => {
            try {
              return await platform.fileUrl(this.entry, rel);
            } catch {
              return await platform.readFile(this.entry, rel);
            }
          };
          const src: { audio?: string | ArrayBuffer; instrumental?: string | ArrayBuffer; vocals?: string | ArrayBuffer } = {};
          if (h.instrumental) {
            src.instrumental = await url(h.instrumental);
            if (h.vocals) {
              src.vocals = await url(h.vocals);
              this.hasGuide = true;
            }
          } else if (h.audio) src.audio = await url(h.audio);
          await player.load(src);
          this.realAudio = true;
          this.analyserNode = player.analyser?.() ?? null;
          try {
            // without a user gesture resume() can stay pending forever: don't block the stage on it
            await Promise.race([eng.ctx.resume(), new Promise((r) => setTimeout(r, 1500))]);
          } catch {}
          this.guide = await platform.getSetting<number>("stage.guideVolume", 0.25).catch(() => 0.25);
          player.setMixer({ guide: this.hasGuide ? this.guide : 0 });
        } catch (e) {
          console.error("[stage] audio load failed", e);
          this.cb.onToast(tx("stage.noAudio"));
          player?.dispose();
          player = null;
          this.hasGuide = false;
          this.realAudio = false;
        }
      }
      if (!player) player = createClockPlayer(this.lastNoteEnd + 4);
      void this.setupVideo();
      if (this.disposed) {
        player.dispose();
        return;
      }
      this.player = player;
      if (this.practice) {
        this.forceGuide();
        this.prefetchSlow();
      }
      const dur = player.duration > 0 && Number.isFinite(player.duration) ? player.duration : this.lastNoteEnd + 4;
      this.endTime = h.end && h.end > 0 ? Math.min(dur, h.end / 1000) : dur;
      if (this.endTime < this.lastNoteEnd + 0.5) this.endTime = Math.max(dur, this.lastNoteEnd + 1);
      player.onEnded(() => this.finish());
      if (this.replay) {
        this.startReplay();
        return;
      }

      // mics
      const songClock = () => this.player?.now() ?? 0;
      if (this.realAudio) getAudioEngine().setSongTempo?.(h.bpm);
      this.assist = new StageAudioAssist(this.hud, {
        toast: (m) => this.cb.onToast(m),
        guideBase: () => (this.hasGuide && !this.guideMuted ? this.guide : NaN),
        setGuide: (v) => this.player?.setMixer({ guide: v }),
        songTitle: h.title,
      });
      if (this.practiceUsed) this.assist.frozen = true;
      for (const p of this.prts) {
        try {
          let mic: MicInput;
          if (this.demo) {
            mic = createDemoMic({ song: this.entry.song, trackIndex: p.lane.trackIndex, songClock, skill: p.idx ? 0.7 : 0.88, seed: 7 + p.idx * 31, ...demoSingerOpts(p.idx) });
          } else {
            mic = await getAudioEngine().openMic({ deviceId: p.setup.micDeviceId, channel: p.setup.channel ?? 0, songClock });
          }
          if (this.disposed) {
            mic.stop();
            return;
          }
          p.mic = mic;
          // record the raw voice for replays (in memory; saved to disk only with the setting on)
          if (!this.practiceUsed && mic.record) {
            try {
              p.rec = mic.record({ maxSec: this.endTime + 10 });
            } catch (e) {
              console.warn("[stage] recorder unavailable", e);
            }
          }
          this.assist.add({
            difficulty: p.setup.difficulty,
            notes: p.lane.notes,
            mic,
            simulated: this.demo,
            onPitch: () => performance.now() - p.lastWall < 200 && p.lastCredit >= 0.5,
          });
          // demo singer "hears" the slowed (pitch-shifted) music and follows it
          p.unsub = mic.onFrame((f) => {
            if (this.phase === "playing" && this.appliedRate === 1) this.assist?.frame(p.idx, f);
            this.handleFrame(p, this.demo && this.pitchShift ? shiftFrame(f, this.pitchShift) : f);
          });
        } catch (e) {
          console.error("[stage] mic failed", e);
          this.cb.onToast(tx("stage.noMic", { name: p.setup.name }));
        }
      }
      this.beginCountdown();
    } catch (e) {
      console.error("[stage] start failed", e);
      this.cb.onToast(tx("stage.startFailed"));
    }
  }

  /**
   * Background video: #VIDEO from the chart, else the Suno video asset saved as background.mp4.
   * Tried in order; a file that is missing or can't be decoded is skipped silently.
   */
  private async setupVideo() {
    if (this.themeMode === "classic") return;
    const h = this.entry.song.header;
    const cands = [h.video, "background.mp4"].filter((x, i, a): x is string => !!x && a.indexOf(x) === i);
    const gap = videoGap(h.extra);
    for (const rel of cands) {
      let url: string;
      if (/^(https?:|blob:|data:)/i.test(rel)) url = rel;
      else {
        try {
          url = await platform.fileUrl(this.entry, rel);
        } catch {
          continue;
        }
      }
      if (this.disposed) return;
      const ok = await new Promise<boolean>((res) => {
        this.video = new VideoBackground(this.bgEl, this.bgGlow, url, gap, res);
      });
      if (this.disposed) return;
      if (ok) {
        this.videoOn = true;
        this.root.classList.add("kst-hasvideo");
        return;
      }
      this.video = null;
    }
  }

  private setPhase(p: Phase) {
    this.phase = p;
    for (const r of this.prts) if (r.rec) r.rec.active = p === "playing" && !this.practiceUsed;
    this.root.dataset.phase = p;
    this.cb.onPhase(p);
    if (this.obsSession && hasStageObservers()) stageUpdate(this.obsSession, { time: this.songTime(), phase: p, rate: this.appliedRate });
  }

  private beginCountdown() {
    this.countdownEnd = performance.now() + COUNTDOWN_SEC * 1000;
    this.setPhase("countdown");
  }

  // ---------------------------------------------------------------- controls
  pause() {
    if (this.phase !== "playing" && this.phase !== "countdown") return;
    if (this.phase === "playing") this.player?.pause();
    this.setPhase("paused");
  }
  resume() {
    if (this.phase !== "paused") return;
    const t = this.player?.now() ?? 0;
    if (t <= 0.05) this.beginCountdown();
    else {
      this.player?.play();
      this.setPhase("playing");
    }
  }
  togglePause() {
    if (this.phase === "paused") this.resume();
    else this.pause();
  }
  restart() {
    if (!this.player) return;
    clearTimeout(this.outroTimer);
    this.player.pause();
    this.player.seek(0);
    this.root.querySelector(".kst-end")?.remove();
    if (this.loop) {
      this.loop = null;
      this.practiceChanged();
    }
    for (const p of this.prts) {
      p.scorer = createScorer(this.entry.song, p.lane.trackIndex, p.setup.difficulty);
      p.hits.clear();
      p.tLen = 0;
      p.prevT = NaN;
      p.shown = 0;
      p.shownInt = -1;
      p.lastCombo = 0;
      p.popup.className = "kst-popup";
      this.resetGold(p, 0);
      p.frames = [];
      p.rec?.reset();
      p.replayIdx = 0;
    }
    for (const l of this.lanes) l.curLine = -2;
    this.assist?.restart();
    this.particles.length = 0;
    this.floaters.length = 0;
    this.crowd = this.crowdBurst = 0;
    for (const p of this.prts) p.credEma = 0;
    this.beginCountdown();
  }
  adjustGuide(delta: number) {
    if (!this.hasGuide) {
      this.cb.onToast(tx("stage.noGuide"));
      return;
    }
    this.guideMuted = false;
    this.guide = clamp(Math.round((this.guide + delta) * 20) / 20, 0, 1);
    this.player?.setMixer({ guide: this.guide });
    this.cb.onToast(tx("stage.guide", { pct: Math.round(this.guide * 100) }));
    platform.setSetting("stage.guideVolume", this.guide).catch(() => {});
  }
  toggleGuideMute() {
    if (!this.hasGuide) {
      this.cb.onToast(tx("stage.noGuide"));
      return;
    }
    this.guideMuted = !this.guideMuted;
    this.player?.setMixer({ guide: this.guideMuted ? 0 : this.guide });
    this.cb.onToast(this.guideMuted ? tx("stage.guideMuted") : tx("stage.guide", { pct: Math.round(this.guide * 100) }));
  }
  /** the song has a separate guide vocal (pause menu: smart guide item) */
  get hasGuideVocal(): boolean {
    return this.hasGuide;
  }
  // ---------------------------------------------------------------- practice
  get practiceState(): PracticeState {
    return { practice: this.practice, loop: !!this.loop, rate: this.rate, ...(this.preparing !== null ? { preparing: this.preparing } : {}) };
  }
  private practiceChanged() {
    this.root.classList.toggle("kst-practicing", this.practice);
    this.cb.onPractice?.(this.practiceState);
  }
  private forceGuide() {
    if (!this.hasGuide) return;
    this.guideMuted = false;
    if (this.guide < 0.5) this.guide = 0.6;
    this.player?.setMixer({ guide: this.guide });
  }
  /** lane index 0's current (or upcoming) line */
  private loopLineNow(): number {
    const l = this.lanes[0];
    const li = this.currentLine(l, this.songTime());
    return clamp(li, 0, l.lines.length - 1);
  }
  private setLoop(line: number) {
    const ln = this.lanes[0].lines[line];
    if (!ln) return;
    const prevEnd = line > 0 ? this.lanes[0].lines[line - 1].end : 0;
    // lead-in: 1.6 s, but don't start inside the previous line unless the gap is tiny
    const start = Math.max(0, Math.min(ln.start - 0.9, Math.max(ln.start - 1.6, prevEnd + 0.1)));
    this.loop = { line, start, end: ln.end + 0.7 };
  }
  /** Enter practice mode (pause menu "Practice this line"). Results get marked as practice. */
  enterPractice(loopLine = true) {
    const was = this.practice;
    this.practice = this.practiceUsed = true;
    if (this.assist) this.assist.frozen = true; // loops / slow-down: no auto-delay
    // practice runs are not replayable (loops / slow-down): free the recording now
    for (const p of this.prts) {
      p.rec?.stop();
      p.rec = undefined;
      p.frames = [];
    }
    this.forceGuide();
    if (loopLine) {
      this.setLoop(this.loopLineNow());
      this.jumpTo(this.loop!.start);
    }
    this.practiceChanged();
    if (!was) {
      this.cb.onToast(tx("stage.practiceMode"));
      this.prefetchSlow();
    }
  }
  /** practice: start stretching the 75% version in the background so S is instant */
  private prefetchSlow() {
    if (this.realAudio && this.player?.prepareRate && !this.player.preservesPitch?.(PRACTICE_RATES[1])) void this.player.prepareRate(PRACTICE_RATES[1]).catch(() => {});
  }
  /** L: loop the current line on/off */
  toggleLoop() {
    if (!this.practice) {
      this.cb.onToast(tx("stage.practiceHint"));
      return;
    }
    if (this.loop) {
      this.loop = null;
      this.cb.onToast(tx("stage.loopOff"));
    } else {
      this.setLoop(this.loopLineNow());
      if (this.songTime() > this.loop!.end) this.jumpTo(this.loop!.start);
      this.cb.onToast(tx("stage.looping", { n: this.loop!.line + 1 }));
    }
    this.practiceChanged();
  }
  /** S: cycle speed 100% / 75% / 50% */
  cycleSpeed() {
    if (!this.practice) {
      this.cb.onToast(tx("stage.practiceHint"));
      return;
    }
    const i = PRACTICE_RATES.indexOf(this.rate);
    void this.requestRate(PRACTICE_RATES[(i + 1) % PRACTICE_RATES.length]);
  }
  /**
   * Change speed. With a pitch-preserving player the slow version is time-stretched in a worker first
   * ("Preparing slow version…"; the song keeps playing at the old speed meanwhile), so the key stays.
   */
  private async requestRate(r: number) {
    const req = ++this.rateReq;
    this.rate = r;
    const pl = this.player;
    if (r !== 1 && this.realAudio && pl?.prepareRate && !pl.preservesPitch?.(r)) {
      this.preparing = 0;
      this.practiceChanged();
      let lastPct = 0;
      const ok = await pl.prepareRate(r, (p) => {
        if (req !== this.rateReq) return;
        this.preparing = p;
        const pct = Math.floor(p * 10);
        if (pct !== lastPct) {
          lastPct = pct;
          this.practiceChanged();
        }
      }).catch(() => false);
      if (req !== this.rateReq || this.disposed || pl !== this.player) return;
      this.preparing = null;
      if (!ok) console.warn("[stage] pitch-preserving slow-down unavailable; resampling");
    }
    this.preparing = null;
    this.setRate(r);
    const st = Math.round(this.pitchShift);
    this.cb.onToast(tx("stage.speed", { pct: Math.round(r * 100) }) + (st ? tx("stage.speedSemis", { st }) : r !== 1 && this.realAudio ? tx("stage.sameKey") : ""));
    this.practiceChanged();
  }
  private setRate(r: number) {
    this.appliedRate = r;
    this.player?.setRate(r);
    this.updatePitchShift();
  }
  /**
   * Pitch-preserving players (time-stretch) keep the key. Otherwise AudioBufferSource resampling drops
   * the music by 12*log2(rate) semitones, and scoring + cursor map the singer back so the notes on the
   * highway stay valid targets.
   */
  private updatePitchShift() {
    const r = this.appliedRate;
    const keeps = r === 1 || !this.realAudio || !!this.player?.preservesPitch?.(r);
    this.pitchShift = keeps ? 0 : 12 * Math.log2(r);
  }
  /** seek and reset per-attempt state (fresh scorers: practice scores are per attempt) */
  private jumpTo(t: number) {
    this.player?.seek(t);
    for (const p of this.prts) {
      p.scorer = createScorer(this.entry.song, p.lane.trackIndex, p.setup.difficulty);
      p.tLen = 0;
      p.prevT = NaN;
      p.lastCombo = -1;
      p.popup.className = "kst-popup";
      for (const n of p.lane.notes) if (n.start + n.duration > t) p.hits.delete(n);
      this.resetGold(p, t);
    }
    for (const l of this.lanes) l.curLine = -2;
  }
  private resetGold(p: PRt, t: number) {
    p.goldIdx = 0;
    while (p.goldIdx < p.golds.length && p.golds[p.goldIdx].start + p.golds[p.goldIdx].duration + GOLD_CHECK_DELAY <= t) p.goldIdx++;
  }
  /** golden note completed at >= 80%: gold burst + "+N" pop at the note's end */
  private checkGolden(p: PRt, now: number) {
    while (p.goldIdx < p.golds.length) {
      const n = p.golds[p.goldIdx];
      const end = n.start + n.duration;
      if (end + GOLD_CHECK_DELAY > now) break;
      p.goldIdx++;
      const hit = p.scorer.noteHit(n);
      if (hit < 0.8) continue;
      const l = p.lane;
      const phx = l.hw.x + l.hw.w * PLAYHEAD;
      const x = Math.max(l.hw.x + l.bh, phx + (end - now) * l.pps);
      const y = this.yOf(l, n.pitch) + (l.players.length > 1 ? (p.slot ? 1 : -1) * l.bh * 0.25 : 0);
      const pts = Math.round(2 * n.duration * l.ppu * hit);
      const k = Math.round(34 * this.hype());
      for (let i = 0; i < k && this.sparkle; i++) this.emit(x, y, this.sparkle, l.bh * 1.1, l.pps * 0.35);
      if (this.floaters.length < 24) {
        this.floaters.push({ kind: "ring", x, y, life: 0, max: 0.7, text: "", size: l.bh * 3.6, color: GOLD });
        this.floaters.push({ kind: "text", x, y: y - l.bh * 1.2 - (l.players.length > 1 ? p.slot * l.bh * 1.3 : 0), life: 0, max: 1.3, text: `+${pts}`, size: Math.max(14, this.vmin * 3.4), color: hit >= 0.98 ? "#FFF3C9" : GOLD });
      }
      this.crowdBurst = Math.max(this.crowdBurst, 0.5);
    }
  }

  private wrapLoop() {
    if (!this.loop) return;
    this.assist?.restart();
    this.jumpTo(this.loop.start);
  }

  /** Enter during the instrumental tail skips to results */
  trySkipOutro(): boolean {
    const t = this.songTime();
    if (this.phase === "playing" && t > this.lastNoteEnd + 1) {
      this.finish();
      return true;
    }
    return false;
  }

  /** end the song now (party target reached): end card, then onFinish with the scores so far */
  finishEarly() {
    if (this.phase === "playing" || this.phase === "paused") this.finish();
  }

  /** is a note starting at `t` hidden by a blind round? */
  private hiddenAt(t: number): boolean {
    const h = this.hideNotes;
    if (!h) return false;
    if (h === true) return true;
    for (const w of h) if (t >= w.start && t < w.end) return true;
    return false;
  }

  private emitProgress(now: number) {
    const obs = this.obsSession && hasStageObservers();
    if (!this.cb.onProgress && !obs) return;
    this.lastProgressWall = performance.now();
    const results = this.prts.map((p) => ({ ...p.scorer.state, lines: p.scorer.state.lines.slice() }));
    this.cb.onProgress?.({ time: now, results });
    if (obs) stageUpdate(this.obsSession, { time: now, phase: this.phase, rate: this.appliedRate, results });
  }

  private finish() {
    if (this.replay) return this.endReplay();
    if (this.phase === "outro" || this.phase === "done" || this.disposed) return;
    this.player?.pause();
    this.setPhase("outro");
    const perf = this.capturePerformance();
    const results: StageResult[] = this.prts.map((p) => {
      const s = p.scorer.finish() as StageResult;
      const st = this.practiceUsed ? { ...this.stats(p), practice: true } : this.stats(p);
      return { ...s, stage: perf ? { ...st, perfId: perf.id } : st };
    });
    this.showEndCard(results);
    this.outroTimer = window.setTimeout(() => {
      if (this.disposed) return;
      this.setPhase("done");
      this.cb.onFinish(results);
    }, END_CARD_MS);
  }

  /** hand the recorded run to the replay store (not for practice runs: loops / slow-down break the timeline) */
  private capturePerformance(): Performance | null {
    for (const p of this.prts) p.rec && (p.rec.active = false);
    if (this.practiceUsed || !this.prts.some((p) => p.frames.length)) return null;
    const perf: Performance = {
      id: `perf-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      entryId: this.entry.id,
      createdAt: Date.now(),
      endTime: this.endTime,
      takes: this.prts.map((p) => {
        const voice = p.rec?.take() ?? null;
        p.rec?.stop();
        return { name: p.setup.name, color: p.setup.color, trackIndex: p.lane.trackIndex, frames: p.frames.slice().sort((a, b) => a.t - b.t), voice };
      }),
    };
    // the singer's monitor effects go into the saved mix (raw voice files stay dry)
    const ap = getAudioPrefs();
    if (ap.fxInMix && fxActive(ap)) perf.fx = { ...fxConfigOf(ap), bpm: this.entry.song.header.bpm };
    setLastPerformance(perf);
    return perf;
  }

  // ---------------------------------------------------------------- replay mode
  private startReplay() {
    const r = this.replay!;
    const player = this.player!;
    player.setMixer({ guide: 0 });
    // recorded voices (or demo hums) on the song clock, a second of margin each side
    const overlays: OverlayTrack[] = [];
    if (this.realAudio && player.setOverlay) {
      const ctx = getAudioEngine().ctx;
      for (const t of r.perf.takes) {
        const v = voiceOf(t, ctx.sampleRate);
        const vb = v && voiceBuffer(ctx, v, r.from - 1, r.to + 1);
        if (vb) {
          overlays.push({ buffer: vb.buffer, at: vb.at, gain: Math.min(4, vb.gain) * (t.voice ? 1 : 0.6) });
          const d = vb.buffer.getChannelData(0);
          for (let i = 0; i < d.length; i += 8) this.replayStats.voicePeak = Math.max(this.replayStats.voicePeak, Math.abs(d[i]));
        }
      }
      player.setOverlay(overlays);
    }
    this.replayStats.voices = overlays.length;
    this.playReplay();
  }

  private playReplay() {
    const r = this.replay!;
    for (const p of this.prts) {
      p.scorer = createScorer(this.entry.song, p.lane.trackIndex, p.setup.difficulty);
      const fr = r.perf.takes[p.idx]?.frames ?? [];
      let i = 0;
      while (i < fr.length && fr[i].t < r.from - 1.5) i++;
      p.replayIdx = i;
      p.hits.clear();
      p.tLen = 0;
      p.prevT = NaN;
      p.shown = 0;
      p.shownInt = -1;
      this.resetGold(p, r.from);
    }
    for (const l of this.lanes) l.curLine = -2;
    this.particles.length = 0;
    this.floaters.length = 0;
    this.replayStats.fed = 0;
    this.player!.play(r.from);
    this.replayStats.overlaySources = ((this.player as { overlaySources?: unknown[] }).overlaySources ?? []).length;
    this.setPhase("playing");
  }

  /** replay: watch the same window again */
  replayAgain() {
    if (!this.replay || !this.player) return;
    this.playReplay();
  }

  /** replay: feed recorded frames up to the current song time */
  private feedReplay(now: number) {
    const r = this.replay!;
    for (const p of this.prts) {
      const fr = r.perf.takes[p.idx]?.frames;
      if (!fr) continue;
      while (p.replayIdx < fr.length && fr[p.replayIdx].t <= now) {
        this.handleFrame(p, fr[p.replayIdx++]);
        this.replayStats.fed++;
      }
    }
  }

  private endReplay() {
    if (this.phase === "done" || this.disposed) return;
    this.player?.pause();
    this.setPhase("done");
    this.replay?.onEnd?.();
  }

  /** "Song complete" card shown for END_CARD_MS before the results screen */
  private showEndCard(results: StageResult[]) {
    this.root.querySelector(".kst-end")?.remove();
    const h = this.entry.song.header;
    const card = el("div", "kst-end", this.root);
    const inner = el("div", "kst-end-inner", card);
    el("div", "kst-end-kicker", inner, this.practiceUsed ? tx("stage.practiceComplete") : tx("stage.songComplete"));
    el("div", "kst-end-title", inner, h.title);
    el("div", "kst-end-artist", inner, h.artist);
    const row = el("div", "kst-end-row", inner);
    this.setups.forEach((s, i) => {
      const chip = el("div", "kst-end-player", row);
      chip.style.setProperty("--pc", s.color);
      chip.style.animationDelay = 250 + i * 140 + "ms";
      el("span", "kst-end-name", chip, s.name);
      el("span", "kst-end-score", chip, fmtNumber(results[i]?.total ?? 0));
    });
    void card.offsetWidth;
    card.classList.add("kst-show");
  }

  private stats(p: PRt) {
    let gHit = 0, gTot = 0, cov = 0, tot = 0;
    for (const n of p.lane.notes) {
      if (n.kind === "freestyle") continue;
      const segs = p.hits.get(n);
      let c = 0;
      if (segs) for (let i = 0; i < segs.length; i += 2) c += segs[i + 1] - segs[i];
      const f = n.duration > 0 ? clamp(c / n.duration, 0, 1) : 0;
      cov += f * n.duration;
      tot += n.duration;
      if (n.kind === "golden" || n.kind === "rapGolden") {
        gTot++;
        if (f >= 0.5) gHit++;
      }
    }
    return { goldenHit: gHit, goldenTotal: gTot, notesHitPct: tot ? cov / tot : 0 };
  }

  dispose() {
    this.disposed = true;
    stageEnded(this.obsSession);
    this.obsSession = 0;
    cancelAnimationFrame(this.raf);
    clearTimeout(this.outroTimer);
    this.ro.disconnect();
    this.assist?.dispose();
    this.assist = null;
    if (this.realAudio && !this.replay) getAudioEngine().setSongTempo?.(undefined);
    for (const p of this.prts) {
      p.unsub?.();
      p.mic?.stop();
    }
    this.player?.pause();
    this.player?.dispose();
    this.video?.dispose();
    this.video = null;
    this.root.innerHTML = "";
    // dev hooks must not keep a finished song (audio, mics, recorded frames) alive
    const w = window as { __kstEngine?: unknown; __kstReplay?: unknown };
    if (w.__kstEngine === this) delete w.__kstEngine;
    if (w.__kstReplay === this) delete w.__kstReplay;
  }

  // ---------------------------------------------------------------- pitch input
  private noteAt(lane: Lane, t: number): Note | null {
    const ns = lane.notes;
    let lo = 0, hi = ns.length - 1, ans = -1;
    while (lo <= hi) {
      const m = (lo + hi) >> 1;
      if (ns[m].start <= t) (ans = m), (lo = m + 1);
      else hi = m - 1;
    }
    if (ans < 0) return null;
    const n = ns[ans];
    return t <= n.start + n.duration ? n : null;
  }

  private handleFrame(p: PRt, f: PitchFrame) {
    if (this.phase !== "playing") return;
    // keep the run for replays (capped: ~40 min of frames)
    if (!this.replay && !this.practiceUsed && p.frames.length < 200_000) p.frames.push({ t: f.t, hz: f.hz, midi: f.midi, clarity: f.clarity, db: f.db });
    // slowed-down practice: the music is transposed by the rate change, so is the singer; map back
    if (this.pitchShift) f = shiftFrame(f, -this.pitchShift);
    try {
      p.scorer.push(f);
    } catch (e) {
      console.warn(e);
    }
    const dt = Number.isFinite(p.prevT) ? clamp(f.t - p.prevT, 0, 0.05) : 0.0116;
    p.prevT = f.t;
    const lane = p.lane;
    const note = this.noteAt(lane, f.t);
    let folded = NaN;
    let credit = 0;
    if (Number.isFinite(f.midi) && f.hz > 0) {
      const target = note && note.kind !== "freestyle" ? note.pitch : lane.center;
      folded = f.midi + 12 * Math.round((target - f.midi) / 12);
      if (note && note.kind !== "freestyle") {
        if (note.kind === "rap" || note.kind === "rapGolden") credit = 1;
        else {
          const tol = DIFFICULTY_TOLERANCE[p.setup.difficulty] ?? DIFFICULTY_TOLERANCE.normal;
          // folded error, same octave-agnostic wrap as the scorer (pitchError in [-6, 6])
          const err = folded - note.pitch;
          const d = Math.abs(err);
          credit = d <= tol.full ? 1 : d >= tol.zero ? 0 : 1 - (d - tol.full) / (tol.zero - tol.full);
          p.coachErr = err;
          p.coachWall = performance.now();
        }
        if (credit >= 0.5) {
          const t0 = Math.max(note.start, f.t - dt);
          const t1 = Math.min(note.start + note.duration, f.t);
          if (t1 > t0) {
            let segs = p.hits.get(note);
            if (!segs) p.hits.set(note, (segs = []));
            const L = segs.length;
            if (L && t0 - segs[L - 1] < 0.06) segs[L - 1] = Math.max(segs[L - 1], t1);
            else segs.push(t0, t1);
          }
        }
      }
    }
    // trail ring
    const i = p.tHead;
    p.tT[i] = f.t;
    p.tM[i] = folded;
    p.tC[i] = credit;
    p.tHead = (i + 1) % TRAIL_CAP;
    p.tLen = Math.min(TRAIL_CAP, p.tLen + 1);
    if (Number.isFinite(folded)) {
      p.lastWall = performance.now();
      p.lastMidi = folded;
    }
    p.lastCredit = credit;
  }

  // ---------------------------------------------------------------- layout
  private layout() {
    const r = this.root.getBoundingClientRect();
    const W = Math.max(320, r.width);
    const H = Math.max(200, r.height);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.W = W;
    this.H = H;
    this.dpr = dpr;
    this.vmin = Math.min(W, H) / 100;
    this.canvas.width = Math.round(W * dpr);
    this.canvas.height = Math.round(H * dpr);
    this.canvas.style.width = W + "px";
    this.canvas.style.height = H + "px";
    const v = this.vmin;
    const mx = Math.max(3 * v, W * 0.03);
    const n = this.lanes.length;
    // [highwayTop, highwayH, lyricsH] as fractions of H
    const spec = n === 1 ? [[0.17, 0.45, 0.3]] : [[0.155, 0.235, 0.16], [0.57, 0.235, 0.16]];
    this.lanes.forEach((l, i) => {
      const [top, hh, lh] = spec[i];
      l.hw = { x: mx, y: H * top, w: W - mx * 2, h: H * hh };
      l.bh = Math.round(l.hw.h / (n === 1 ? 11 : 9.5));
      l.pps = (l.hw.w * (1 - PLAYHEAD)) / AHEAD_SEC;
      l.lyr.style.left = mx + "px";
      l.lyr.style.width = W - mx * 2 + "px";
      l.lyr.style.top = l.hw.y + l.hw.h + v * 1.2 + "px";
      l.lyr.style.height = H * lh + "px";
      l.baseFont = n === 1 ? v * 7.2 : v * 4.9;
      l.lyr.style.setProperty("--fs", l.baseFont + "px");
      l.lyr.style.setProperty("--fsn", (n === 1 ? v * 3.9 : v * 2.9) + "px");
      l.sprites.clear();
      l.gx = null;
      l.curLine = -2; // refit fonts
    });
    for (const p of this.prts) {
      const l = p.lane;
      const per = l.players.length;
      p.popup.style.left = l.hw.x + l.hw.w * PLAYHEAD + v * 2.5 + "px";
      p.popup.style.top = l.hw.y + (l.hw.h / per) * p.slot + v * 1.5 + "px";
      p.dot = makeDot(p.color, v * 4, dpr, 0.12);
      p.fill = p.fillGold = null;
    }
    {
      const first = this.lanes[0].hw;
      const last = this.lanes[this.lanes.length - 1].hw;
      const mw = Math.max(7, v * 1.15);
      const right = first.x + first.w;
      this.meter = { x: right + (W - right) / 2 - mw / 2, y: first.y + v * 1.5, w: mw, h: last.y + last.h - first.y - v * 3 };
      const g = this.ctx.createLinearGradient(0, this.meter.y + this.meter.h, 0, this.meter.y);
      g.addColorStop(0, "#3DE0FF");
      g.addColorStop(0.5, "#FF3D8B");
      g.addColorStop(0.85, "#FFC53D");
      g.addColorStop(1, "#FFF3C9");
      this.meterGrad = g;
      this.meterLabel.style.left = this.meter.x + mw / 2 + "px";
      this.meterLabel.style.top = this.meter.y + this.meter.h + v * 1.2 + "px";
    }
    this.sparkle = makeSparkle(GOLD, v * 1.6, dpr);
    this.goldDot = makeDot(GOLD, v * 1.2, dpr);
    this.makeAmbient();
    this.themeBg.resize(W, H);
    if (!this.ambient.length) {
      for (let i = 0; i < 70; i++) {
        this.ambient.push({ x: Math.random(), y: Math.random(), s: 0.25 + Math.random() * 0.9, v: 0.004 + Math.random() * 0.012, a: 0.08 + Math.random() * 0.25, ph: Math.random() * 6.28, img: i % 4 });
      }
    }
  }

  private sprite(l: Lane, key: string, color: string, h: number, blur: number, solid = true, core: string | null = "rgba(255,255,255,0.55)") {
    let s = l.sprites.get(key);
    if (!s) l.sprites.set(key, (s = new CapsuleSprite(color, h, blur, this.dpr, core, solid)));
    return s;
  }

  // ---------------------------------------------------------------- loop
  songTime(): number {
    if (this.phase === "countdown") return -Math.max(0, this.countdownEnd - performance.now()) / 1000 + (this.player?.now() ?? 0);
    return this.player?.now() ?? 0;
  }

  private frame = (wall: number) => {
    if (this.disposed) return;
    this.raf = requestAnimationFrame(this.frame);
    const dt = this.lastFrameWall ? clamp((wall - this.lastFrameWall) / 1000, 0, 0.1) : 1 / 60;
    this.lastFrameWall = wall;
    this.fps(dt);

    if (this.phase === "countdown" && performance.now() >= this.countdownEnd && this.player) {
      const aligned = this.devMicAlign();
      this.player.play(aligned ?? this.player.now());
      this.setPhase("playing");
    }
    if (this.appliedRate !== 1) this.updatePitchShift();
    const now = this.songTime();
    if (this.phase === "playing" && this.replay) {
      this.feedReplay(now);
      for (const p of this.prts) {
        let r: LineResult | null = null;
        try {
          r = p.scorer?.tick(now) ?? null;
        } catch (e) {
          console.warn(e);
        }
        if (r) this.popup(p, r);
        this.checkGolden(p, now);
      }
      if (now >= this.replay.to || (!this.player?.playing && now > this.replay.from + 0.5)) this.endReplay();
    } else if (this.phase === "playing") {
      let lineDone = false;
      for (const p of this.prts) {
        if (!p.scorer) continue;
        let r: LineResult | null = null;
        try {
          r = p.scorer.tick(now);
        } catch (e) {
          console.warn(e);
        }
        if (r) {
          lineDone = true;
          this.popup(p, r);
        }
        this.checkGolden(p, now);
      }
      if (lineDone || performance.now() - this.lastProgressWall > 200) this.emitProgress(now);
      if (this.loop && now >= this.loop.end) this.wrapLoop();
      else if (now >= this.endTime - 0.03) this.finish();
    }
    // energy (on-pitch) for background
    let on = 0;
    for (const p of this.prts) if (performance.now() - p.lastWall < 150 && p.lastCredit >= 0.5) on++;
    const target = this.prts.length ? on / this.prts.length : 0;
    this.energy += (target - this.energy) * (1 - Math.exp(-dt * (target > this.energy ? 6 : 1.5)));
    this.updateCrowd(now, dt);
    this.updateBeat(dt);
    this.assist?.tick(now, dt, this.phase === "playing" && !this.replay);

    const j0 = performance.now();
    if (this.videoOn) this.video!.sync(now, this.phase === "playing", this.appliedRate);
    else this.themeBg.draw(wall / 1000, this.beat.pulse, this.beat.level);
    this.draw(now, dt);
    this.updateDom(now, dt);
    const js = performance.now() - j0;
    this.jsAcc += js;
    if (js > this.jsMax) this.jsMax = js;
  };

  /** crowd meter: rises with recent on-pitch credit (inside notes) and the line combo */
  private updateCrowd(now: number, dt: number) {
    if (!this.prts.length) return;
    let sum = 0;
    const wall = performance.now();
    for (const p of this.prts) {
      const n = this.phase === "playing" ? this.noteAt(p.lane, now) : null;
      if (n && n.kind !== "freestyle") {
        const c = wall - p.lastWall < 150 ? p.lastCredit : 0;
        p.credEma += (c - p.credEma) * (1 - Math.exp(-dt / 1.5));
      } else p.credEma *= Math.exp(-dt / 8); // gaps: slow cool-down
      const combo = p.scorer?.state.combo ?? 0;
      sum += 0.68 * p.credEma + 0.32 * Math.min(1, combo / 6);
    }
    const target = clamp(sum / this.prts.length + this.crowdBurst * 0.12, 0, 1);
    this.crowd += (target - this.crowd) * (1 - Math.exp(-dt * (target > this.crowd ? 2.5 : 0.8)));
    this.crowdBurst = Math.max(0, this.crowdBurst - dt / 1.3);
  }

  private updatePractice() {
    const prep = this.preparing === null ? -1 : Math.floor(this.preparing * 20);
    const key = this.practice ? `${this.loop ? this.loop.line : -1}|${this.rate}|${Math.round(this.pitchShift)}|${prep}` : "";
    if (key === this.practiceKey) return;
    this.practiceKey = key;
    const e = this.practiceEl;
    e.textContent = "";
    e.classList.toggle("kst-show", this.practice);
    if (!this.practice) return;
    el("span", "kst-practice-tag", e, tx("stage.practiceTag"));
    el("span", "kst-practice-item" + (this.loop ? " kst-on" : ""), e, this.loop ? `⟳ ${tx("stage.line", { n: this.loop.line + 1 })}` : `⟳ ${tx("stage.loopOff")}`);
    el("span", "kst-practice-item" + (this.rate !== 1 ? " kst-on" : ""), e, tx("stage.pctSpeed", { pct: Math.round(this.rate * 100) }));
    if (this.preparing !== null) {
      const pr = el("span", "kst-practice-item kst-prep", e, tx("stage.preparing", { pct: Math.round(this.preparing * 100) }));
      pr.style.setProperty("--p", String(this.preparing));
    }
    const st = Math.round(this.pitchShift);
    if (st) el("span", "kst-practice-item", e, tx("stage.key", { st: `${st > 0 ? "+" : "−"}${Math.abs(st)}` }));
    el("span", "kst-practice-keys", e, tx("stage.practiceKeys"));
  }

  private fps(dt: number) {
    const a = this.fpsAcc;
    a.n++;
    a.t += dt;
    a.worst = Math.max(a.worst, dt);
    if (a.t >= 1) {
      a.fps = a.n / a.t;
      (window as any).__stageStats = { fps: Math.round(a.fps * 10) / 10, worstMs: Math.round(a.worst * 1000), jsMs: Math.round((this.jsAcc / a.n) * 100) / 100, jsMaxMs: Math.round(this.jsMax * 100) / 100, w: this.canvas.width, h: this.canvas.height };
      a.n = 0;
      a.t = 0;
      this.jsAcc = 0;
      this.jsMax = 0;
      a.worst = 0;
    }
  }

  // ---------------------------------------------------------------- drawing
  private yOf(l: Lane, pitch: number): number {
    const pad = l.bh * 0.9;
    const inner = l.hw.h - pad * 2;
    const y = l.hw.y + l.hw.h / 2 - ((pitch - l.center) / l.span) * inner;
    return clamp(y, l.hw.y + pad * 0.6, l.hw.y + l.hw.h - pad * 0.6);
  }

  private updateRange(l: Lane, now: number, dt: number) {
    const t0 = now - 1.2, t1 = now + AHEAD_SEC;
    let lo = Infinity, hi = -Infinity;
    for (const n of l.notes) {
      if (n.start > t1) break;
      if (n.start + n.duration < t0 || n.kind === "freestyle") continue;
      lo = Math.min(lo, n.pitch);
      hi = Math.max(hi, n.pitch);
    }
    if (lo === Infinity) {
      // nothing visible: look at the next line
      const nx = l.notes.find((n) => n.start > now && n.kind !== "freestyle");
      if (nx) {
        const line = l.lines.find((ln) => ln.notes.includes(nx));
        for (const n of line?.notes ?? [nx]) {
          if (n.kind === "freestyle") continue;
          lo = Math.min(lo, n.pitch);
          hi = Math.max(hi, n.pitch);
        }
      }
    }
    if (lo === Infinity) return;
    const c = (lo + hi) / 2;
    const s = Math.max(hi - lo + 4, 11);
    if (!l.rangeInit) {
      l.center = c;
      l.span = s;
      l.rangeInit = true;
      return;
    }
    const k = 1 - Math.exp(-dt * 2.2);
    l.center += (c - l.center) * k;
    l.span += (s - l.span) * k;
  }

  private draw(now: number, dt: number) {
    const ctx = this.ctx;
    const { W, H, dpr } = this;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    this.drawAmbient(dt);
    for (const l of this.lanes) {
      this.updateRange(l, now, dt);
      this.drawLane(l, now);
    }
    for (const l of this.lanes) for (const p of l.players) this.drawTrail(p, now, dt);
    this.drawMeter();
    this.drawParticles(dt);
  }

  private drawAmbient(dt: number) {
    const ctx = this.ctx;
    const { W, H } = this;
    const boost = 1 + this.energy * 3;
    ctx.globalCompositeOperation = "lighter";
    const t = performance.now() / 1000;
    for (const a of this.ambient) {
      a.y -= a.v * dt * boost;
      if (a.y < -0.05) (a.y = 1.05), (a.x = Math.random());
      const x = a.x * W + Math.sin(t * 0.3 + a.ph) * this.vmin * 2;
      const s = this.vmin * 1.4 * a.s * (1 + this.energy * 0.4);
      ctx.globalAlpha = a.a * (0.6 + 0.4 * Math.sin(t * 1.3 + a.ph)) * (0.7 + this.energy * 0.6);
      ctx.drawImage(this.ambientImgs[a.img], x - s, a.y * H - s, s * 2, s * 2);
    }
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = "source-over";
  }

  /** gradients, dash patterns and note sprites of a lane for the current layout + theme */
  private laneGfx(l: Lane): LaneGfx {
    const ctx = this.ctx;
    const { hw, bh } = l;
    const phx = hw.x + hw.w * PLAYHEAD;
    const v = this.vmin;
    const panel = ctx.createLinearGradient(0, hw.y, 0, hw.y + hw.h);
    panel.addColorStop(0, this.theme.panel[0]);
    panel.addColorStop(1, this.theme.panel[1]);
    const past = ctx.createLinearGradient(hw.x, 0, phx, 0);
    past.addColorStop(0, "rgba(8,5,20,0.45)");
    past.addColorStop(1, "rgba(8,5,20,0.0)");
    const head = ctx.createLinearGradient(0, hw.y, 0, hw.y + hw.h);
    head.addColorStop(0, "rgba(255,255,255,0)");
    head.addColorStop(0.2, "rgba(255,255,255,0.75)");
    head.addColorStop(0.8, "rgba(255,255,255,0.75)");
    head.addColorStop(1, "rgba(255,255,255,0)");
    const bar = (base: string, k: number) => {
      const muted = mix(base, "#140E2C", k);
      return this.sprite(l, `b${muted}`, muted, bh, bh * 0.3, true, "rgba(255,255,255,0.22)");
    };
    return {
      panel,
      past,
      head,
      stroke: rgba(l.color, 0.16),
      lineDash: [v * 0.6, v * 0.6],
      freeDash: [bh * 0.35, bh * 0.3],
      bar: bar(l.color, 0.58),
      barGold: bar(GOLD, 0.45),
    };
  }

  private fillSprite(l: Lane, col: string, fillH: number): CapsuleSprite {
    return this.sprite(l, `f${col}${fillH}`, col, fillH, l.bh * 0.42, true, "rgba(255,255,255,0.6)");
  }

  private drawLane(l: Lane, now: number) {
    const ctx = this.ctx;
    const { hw, bh, pps } = l;
    const phx = hw.x + hw.w * PLAYHEAD;
    const v = this.vmin;
    const R = v * 2.2;
    const gx = (l.gx ??= this.laneGfx(l));

    // panel
    ctx.fillStyle = gx.panel;
    ctx.beginPath();
    ctx.roundRect(hw.x, hw.y, hw.w, hw.h, R);
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = gx.stroke;
    ctx.stroke();

    ctx.save();
    ctx.beginPath();
    ctx.roundRect(hw.x, hw.y, hw.w, hw.h, R);
    ctx.clip();
    // past region tint
    ctx.fillStyle = gx.past;
    ctx.fillRect(hw.x, hw.y, phx - hw.x, hw.h);
    // staff lines
    ctx.strokeStyle = "rgba(200,190,255,0.06)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = 1; i < 6; i++) {
      const y = Math.round(hw.y + (hw.h * i) / 6) + 0.5;
      ctx.moveTo(hw.x, y);
      ctx.lineTo(hw.x + hw.w, y);
    }
    ctx.stroke();

    // line start markers (subtle)
    ctx.strokeStyle = "rgba(200,190,255,0.08)";
    ctx.setLineDash(gx.lineDash);
    ctx.beginPath();
    for (const ln of l.lines) {
      const x = phx + (ln.start - now) * pps - bh * 0.4;
      if (x < hw.x || x > hw.x + hw.w) continue;
      ctx.moveTo(x, hw.y + v);
      ctx.lineTo(x, hw.y + hw.h - v);
    }
    ctx.stroke();
    ctx.setLineDash(NO_DASH);

    // notes
    const tMin = now - (phx - hw.x) / pps - 0.2;
    const tMax = now + (hw.x + hw.w - phx) / pps + 0.2;
    const per = l.players.length || 1;
    const fillH = per > 1 ? Math.round(bh * 0.5) : bh;
    const tsec = performance.now() / 1000;
    for (let ni = 0; ni < l.notes.length; ni++) {
      const n = l.notes[ni];
      if (n.start > tMax) break;
      if (n.start + n.duration < tMin) continue;
      const x0 = phx + (n.start - now) * pps;
      const x1 = x0 + Math.max(n.duration * pps - 2, bh * 0.6);
      const y = this.yOf(l, n.pitch);
      const past = n.start + n.duration < now;
      const active = now >= n.start && now <= n.start + n.duration;
      const golden = n.kind === "golden" || n.kind === "rapGolden";
      const base = golden ? GOLD : l.color;
      const r = bh / 2;
      const hidden = this.hiddenAt(n.start);
      if (hidden) {
        // blind round: no bar, only the hit fills drawn below reveal where the note was
      } else if (n.kind === "freestyle" || n.kind === "rap" || n.kind === "rapGolden") {
        ctx.beginPath();
        ctx.roundRect(x0, y - bh / 2, x1 - x0, bh, r);
        ctx.fillStyle = rgba(base, 0.07);
        ctx.fill();
        if (n.kind === "freestyle") ctx.setLineDash(gx.freeDash);
        ctx.lineWidth = Math.max(2, bh * 0.09);
        ctx.strokeStyle = rgba(base, past ? 0.3 : 0.8);
        ctx.stroke();
        if (n.kind === "freestyle") ctx.setLineDash(NO_DASH);
      } else {
        const sp = golden ? gx.barGold : gx.bar;
        if (past) ctx.globalAlpha = 0.45;
        sp.draw(ctx, x0, x1, y);
        ctx.globalAlpha = 1;
        if (active || golden) {
          ctx.beginPath();
          ctx.roundRect(x0, y - bh / 2, x1 - x0, bh, r);
          ctx.lineWidth = active ? Math.max(2, bh * 0.08) : Math.max(1.5, bh * 0.05);
          ctx.strokeStyle = active ? "rgba(255,255,255,0.9)" : rgba(GOLD, past ? 0.35 : 0.9);
          ctx.stroke();
        }
      }
      // hit fills
      for (const p of l.players) {
        const segs = p.hits.get(n);
        if (!segs) continue;
        const yy = per > 1 ? y + (p.slot === 0 ? -bh / 4 : bh / 4) : y;
        const sp = golden ? (p.fillGold ??= this.fillSprite(l, GOLD, fillH)) : (p.fill ??= this.fillSprite(l, p.color, fillH));
        for (let i = 0; i < segs.length; i += 2) {
          const a = phx + (segs[i] - now) * pps;
          const b = Math.min(x1, phx + (segs[i + 1] - now) * pps);
          if (b - a < 0.5) continue;
          sp.draw(ctx, Math.max(x0, a), Math.max(b, Math.max(x0, a) + fillH * 0.5), yy);
        }
      }
      // golden shimmer + sparkles
      if (golden && !past && !hidden && this.sparkle) {
        ctx.globalCompositeOperation = "lighter";
        const len = x1 - x0;
        for (let k = 0; k < 3; k++) {
          const ph = (tsec * 0.8 + k * 0.37 + ni * 0.21) % 1;
          const sx = x0 + len * ((k * 0.33 + ni * 0.17 + tsec * 0.05) % 1);
          const a = Math.sin(ph * Math.PI);
          const s = bh * 0.7 * a;
          ctx.globalAlpha = a * 0.9;
          ctx.drawImage(this.sparkle, sx - s, y - bh * 0.6 - s, s * 2, s * 2);
        }
        ctx.globalAlpha = 1;
        ctx.globalCompositeOperation = "source-over";
      }
    }

    // playhead
    ctx.fillStyle = "rgba(255,255,255,0.05)";
    ctx.fillRect(phx - v * 1.2, hw.y, v * 2.4, hw.h);
    ctx.fillStyle = gx.head;
    ctx.fillRect(phx - 1.5, hw.y, 3, hw.h);
    ctx.restore();
  }

  private drawTrail(p: PRt, now: number, dt: number) {
    const ctx = this.ctx;
    const l = p.lane;
    const phx = l.hw.x + l.hw.w * PLAYHEAD;
    const span = (phx - l.hw.x) / l.pps;
    const bh = l.bh;
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(l.hw.x, l.hw.y, l.hw.w, l.hw.h, this.vmin * 2.2);
    ctx.clip();
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    const N = p.tLen;
    // two passes: soft wide glow, then the bright core
    for (let pass = 0; pass < 2; pass++) {
      const core = pass === 1;
      const alpha = core ? 0.9 : 0.16;
      ctx.lineWidth = core ? bh * 0.16 : bh * 0.6;
      let px = NaN, py = NaN, pt = NaN;
      for (let k = N - 1; k >= 0; k--) {
        const i = (p.tHead - 1 - k + TRAIL_CAP * 2) % TRAIL_CAP;
        const t = p.tT[i];
        const age = now - t;
        if (age > span || age < -0.05) {
          px = NaN;
          continue;
        }
        const m = p.tM[i];
        if (!Number.isFinite(m)) {
          px = NaN;
          continue;
        }
        const x = phx - age * l.pps;
        const y = this.yOf(l, m);
        if (Number.isFinite(px) && t - pt < 0.09) {
          const fade = Math.pow(1 - clamp(age / span, 0, 1), 1.8);
          const c = p.tC[i];
          ctx.globalAlpha = alpha * fade;
          ctx.strokeStyle = core ? (c >= 0.5 ? p.trailHi : p.trailLo) : p.color;
          ctx.beginPath();
          ctx.moveTo(px, py);
          ctx.lineTo(x, y);
          ctx.stroke();
        }
        px = x;
        py = y;
        pt = t;
      }
    }
    ctx.globalAlpha = 1;
    ctx.restore();

    // cursor
    const fresh = performance.now() - p.lastWall < 140 && this.phase === "playing";
    p.curA += ((fresh ? 1 : 0) - p.curA) * (1 - Math.exp(-dt * (fresh ? 20 : 6)));
    if (Number.isFinite(p.lastMidi)) {
      const ty = this.yOf(l, p.lastMidi);
      p.curY = Number.isFinite(p.curY) ? p.curY + (ty - p.curY) * (1 - Math.exp(-dt * 28)) : ty;
    }
    if (p.curA < 0.02 || !Number.isFinite(p.curY) || !p.dot) return;
    const on = p.lastCredit >= 0.5 && fresh;
    const tsec = performance.now() / 1000;
    const R = bh * (on ? 1.5 + Math.sin(tsec * 12) * 0.12 : 1.0);
    ctx.globalCompositeOperation = "lighter";
    ctx.globalAlpha = p.curA * (on ? 1 : 0.6);
    ctx.drawImage(p.dot, phx - R, p.curY - R, R * 2, R * 2);
    ctx.globalCompositeOperation = "source-over";
    ctx.globalAlpha = p.curA;
    ctx.beginPath();
    ctx.arc(phx, p.curY, bh * 0.3, 0, Math.PI * 2);
    ctx.fillStyle = "#fff";
    ctx.fill();
    ctx.lineWidth = Math.max(2, bh * 0.09);
    ctx.strokeStyle = p.color;
    ctx.stroke();
    ctx.globalAlpha = 1;
    this.drawCoach(p, phx, dt);
    if (on) {
      const note = this.noteAt(l, now);
      const golden = note && (note.kind === "golden" || note.kind === "rapGolden");
      p.goldEmit += dt * (golden ? 40 : 18) * this.hype();
      while (p.goldEmit >= 1) {
        p.goldEmit -= 1;
        this.emit(phx, p.curY, golden ? this.sparkle! : p.dot!, golden ? bh * 0.9 : bh * 0.35, l.pps);
      }
    }
  }

  /**
   * Pitch direction coaching: a small chevron beside the cursor pointing toward the note while the
   * singer is voiced inside a note but outside the full-credit tolerance (octave-folded, like scoring).
   * Two chevrons when the error is large. Smoothed + hysteresis so it doesn't flicker on vibrato.
   */
  private drawCoach(p: PRt, phx: number, dt: number) {
    if (this.hideNotes && this.hiddenAt(this.songTime())) return; // blind: no pitch hints
    const wallNow = performance.now();
    const live = wallNow - p.coachWall < 160 && wallNow - p.lastWall < 160 && this.phase === "playing";
    if (live) p.coachEma += (p.coachErr - p.coachEma) * (1 - Math.exp(-dt * 9));
    const a = Math.abs(p.coachEma);
    const tol = p.coachTol;
    // hysteresis: show beyond tol + 0.15, hide below tol - 0.05
    let dir = p.coachDir;
    if (!live) dir = 0;
    else if (a > tol + 0.15) dir = p.coachEma < 0 ? 1 : -1; // flat -> sing higher (up)
    else if (a < tol - 0.05) dir = 0;
    if (dir) p.coachDir = dir;
    const want = dir ? 1 : 0;
    p.coachA += (want - p.coachA) * (1 - Math.exp(-dt * (want ? 14 : 8)));
    if (!dir) {
      if (p.coachA < 0.02) p.coachDir = 0;
    }
    if (p.coachA < 0.02 || !p.coachDir || !Number.isFinite(p.curY)) return;
    const d = p.coachDir;
    const bh = p.lane.bh;
    const ctx = this.ctx;
    const t = wallNow / 1000;
    const s = Math.max(5, bh * 0.42); // half-width of a chevron
    const bob = Math.sin(t * 9) * bh * 0.08 * d;
    const x = phx + bh * 1.25;
    const y0 = p.curY - d * (bh * 0.55) - bob;
    const n = a > tol + 1.2 ? 2 : 1;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    for (let k = 0; k < n; k++) {
      const yy = y0 - d * k * s * 0.85;
      const alpha = p.coachA * (k ? 0.55 : 0.95);
      for (let pass = 0; pass < 2; pass++) {
        ctx.globalAlpha = alpha * (pass ? 1 : 0.35);
        ctx.lineWidth = pass ? Math.max(2, bh * 0.13) : Math.max(5, bh * 0.36);
        ctx.strokeStyle = pass ? "#FFFFFF" : p.color;
        ctx.beginPath();
        ctx.moveTo(x - s, yy + d * s * 0.5);
        ctx.lineTo(x, yy - d * s * 0.5);
        ctx.lineTo(x + s, yy + d * s * 0.5);
        ctx.stroke();
      }
    }
    ctx.globalAlpha = 1;
  }

  /** vertical crowd meter at the right edge of the highway */
  private drawMeter() {
    const ctx = this.ctx;
    const { x, y, w, h } = this.meter;
    if (h <= 0) return;
    const r = w / 2;
    const c = this.crowd;
    const b = this.crowdBurst;
    ctx.fillStyle = "rgba(255,255,255,0.07)";
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, r);
    ctx.fill();
    const fh = Math.max(w, h * c);
    const top = y + h - fh;
    ctx.fillStyle = this.meterGrad ?? "#FF3D8B";
    ctx.globalAlpha = 0.55 + 0.45 * Math.min(1, c * 1.4 + b);
    ctx.beginPath();
    ctx.roundRect(x, top, w, fh, r);
    ctx.fill();
    ctx.globalAlpha = 1;
    // notches every 10%
    ctx.fillStyle = "rgba(14,11,31,0.55)";
    for (let i = 1; i < 10; i++) ctx.fillRect(x, Math.round(y + (h * i) / 10), w, 1.5);
    // glowing cap + burst flash
    const img = c > 0.8 || b > 0 ? this.goldDot : this.lanes[0]?.players[0]?.dot ?? this.goldDot;
    if (img) {
      ctx.globalCompositeOperation = "lighter";
      const R = w * (1.6 + c * 1.2 + b * 5);
      ctx.globalAlpha = 0.35 + c * 0.4 + b * 0.6;
      ctx.drawImage(img, x + r - R, top - R, R * 2, R * 2);
      if (b > 0) {
        // shockwave ring
        ctx.globalAlpha = b * 0.8;
        ctx.strokeStyle = GOLD;
        ctx.lineWidth = Math.max(2, w * 0.35);
        ctx.beginPath();
        ctx.arc(x + r, top, w * (2 + (1 - b) * 9), 0, Math.PI * 2);
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = "source-over";
    }
  }

  /** particle emission multiplier from the crowd meter (0.45..1.6) */
  private hype(): number {
    return 0.45 + this.crowd * 1.15;
  }

  private emit(x: number, y: number, img: HTMLCanvasElement, size: number, pps: number) {
    if (this.particles.length > 260) return;
    const a = Math.random() * Math.PI * 2;
    const sp = this.vmin * (2 + Math.random() * 6);
    this.particles.push({
      x, y, vx: -pps * (0.6 + Math.random() * 0.5) + Math.cos(a) * sp, vy: Math.sin(a) * sp - this.vmin * 2,
      life: 0, max: 0.45 + Math.random() * 0.5, size: size * (0.6 + Math.random() * 0.6), img, spin: Math.random(),
    });
  }

  private drawParticles(dt: number) {
    const ctx = this.ctx;
    ctx.globalCompositeOperation = "lighter";
    const ps = this.particles;
    let w = 0;
    for (let i = 0; i < ps.length; i++) {
      const p = ps[i];
      p.life += dt;
      if (p.life >= p.max) continue;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.vy += this.vmin * 6 * dt;
      const k = 1 - p.life / p.max;
      const s = p.size * (0.4 + k * 0.6);
      ctx.globalAlpha = k;
      ctx.drawImage(p.img, p.x - s, p.y - s, s * 2, s * 2);
      ps[w++] = p;
    }
    ps.length = w;
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = "source-over";
    this.drawFloaters(dt);
  }

  private drawFloaters(dt: number) {
    const fs = this.floaters;
    if (!fs.length) return;
    const ctx = this.ctx;
    let w = 0;
    for (let i = 0; i < fs.length; i++) {
      const f = fs[i];
      f.life += dt;
      if (f.life >= f.max) continue;
      const k = f.life / f.max;
      if (f.kind === "ring") {
        const e = 1 - Math.pow(1 - k, 3);
        ctx.globalCompositeOperation = "lighter";
        ctx.globalAlpha = (1 - k) * 0.9;
        ctx.strokeStyle = f.color;
        ctx.lineWidth = Math.max(2, f.size * 0.06 * (1 - k));
        ctx.beginPath();
        ctx.arc(f.x, f.y, f.size * (0.15 + e * 0.85), 0, Math.PI * 2);
        ctx.stroke();
        ctx.globalCompositeOperation = "source-over";
      } else {
        const pop = k < 0.15 ? 0.6 + (k / 0.15) * 0.55 : k < 0.25 ? 1.15 - ((k - 0.15) / 0.1) * 0.15 : 1;
        ctx.globalAlpha = k > 0.7 ? (1 - k) / 0.3 : 1;
        ctx.font = `700 ${Math.round(f.size * pop)}px "Space Grotesk", Inter, sans-serif`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        const y = f.y - k * this.vmin * 4;
        ctx.lineWidth = Math.max(3, f.size * 0.16);
        ctx.strokeStyle = "rgba(40,22,0,0.65)";
        ctx.strokeText(f.text, f.x, y);
        ctx.fillStyle = f.color;
        ctx.fillText(f.text, f.x, y);
      }
      fs[w++] = f;
    }
    fs.length = w;
    ctx.globalAlpha = 1;
  }

  // ---------------------------------------------------------------- DOM HUD
  private popup(p: PRt, r: LineResult) {
    const text: Record<string, string> = { perfect: tx("pop.perfect"), great: tx("pop.great"), good: tx("pop.good"), ok: tx("pop.ok"), miss: "" };
    const t = text[r.rating] ?? "";
    if (!t) return;
    const e = p.popup;
    e.textContent = t;
    e.className = "kst-popup";
    void e.offsetWidth;
    e.className = `kst-popup kst-pop-${r.rating} kst-pop-go`;
    if (r.rating === "perfect") {
      this.crowdBurst = 1;
      // crowd goes wild: sparkles fountain out of the meter top
      const m = this.meter;
      const top = m.y + m.h * (1 - this.crowd);
      for (let i = 0; i < 26 && this.sparkle; i++) this.emit(m.x + m.w / 2, top, this.sparkle, m.w * 2.2, this.vmin * 3);
    }
    if (r.rating === "perfect" || r.rating === "great") {
      // burst
      const l = p.lane;
      const phx = l.hw.x + l.hw.w * PLAYHEAD;
      const y = Number.isFinite(p.curY) ? p.curY : l.hw.y + l.hw.h / 2;
      const k = Math.round((r.rating === "perfect" ? 40 : 18) * this.hype());
      for (let i = 0; i < k; i++) this.emit(phx, y, r.rating === "perfect" ? this.sparkle! : p.dot!, l.bh * 0.8, l.pps * 0.3);
    }
  }

  private currentLine(l: Lane, now: number): number {
    const ls = l.lines;
    for (let i = 0; i < ls.length; i++) if (ls[i].end > now - 0.2) return i;
    return ls.length;
  }

  private buildLine(l: Lane, i: number) {
    l.curLine = i;
    l.syls = [];
    l.cur.textContent = "";
    l.next.textContent = "";
    l.cur.style.fontSize = "";
    l.cur.classList.remove("kst-two");
    const line = l.lines[i];
    if (line) {
      for (const n of line.notes) {
        const txt = sylText(n.text);
        const s: HTMLSpanElement = el("span", "kst-syl" + (n.kind === "golden" || n.kind === "rapGolden" ? " kst-gold" : "") + (n.kind === "freestyle" ? " kst-free" : ""), l.cur);
        el("span", "kst-lo", s, txt);
        const hi = el("span", "kst-hi", s, txt);
        l.syls.push({ el: s, hi, note: n, lastP: -1, active: false });
      }
    }
    const nx = l.lines[i + 1];
    l.next.textContent = nx ? nx.notes.map((n) => sylText(n.text)).join("") : "";
    l.next.style.fontSize = "";
    if (line) this.fitLine(l);
    // next-line preview: shrink up to 30%, then ellipsis
    const availN = l.lyr.clientWidth * 0.96;
    const wn = l.next.scrollWidth;
    if (wn > availN && wn > 0) l.next.style.fontSize = `calc(var(--fsn) * ${Math.max(0.7, availN / wn).toFixed(3)})`;
    l.cur.classList.remove("kst-enter");
    void l.cur.offsetWidth;
    l.cur.classList.add("kst-enter");
  }

  /**
   * Auto-fit the current line: keep the base size when it fits; shrink a little (down to 80%) when
   * it is slightly too wide; otherwise wrap into two rows balanced at a word boundary (then shrink
   * as needed, also to fit the lyrics box height).
   */
  private fitLine(l: Lane) {
    const avail = l.lyr.clientWidth * 0.96;
    const w = l.cur.scrollWidth;
    if (!(w > avail) || !l.syls.length) return;
    if (avail / w >= 0.8) {
      l.cur.style.fontSize = (l.baseFont * avail) / w + "px";
      return;
    }
    const widths = l.syls.map((s) => s.el.getBoundingClientRect().width);
    // measure the other rows before restructuring (the flex box squeezes them once the line wraps)
    const room = l.lyr.clientHeight - l.next.offsetHeight - l.dots.offsetHeight - this.vmin * 1.4;
    const total = widths.reduce((a, b) => a + b, 0);
    // break candidates: before a syllable that starts a new word
    let best = -1, bestMax = Infinity, acc = 0;
    for (let k = 1; k < l.syls.length; k++) {
      acc += widths[k - 1];
      const a = l.syls[k - 1].note.text, b = l.syls[k].note.text;
      if (!(/\s$/.test(a) || /^\s/.test(b))) continue;
      const mx = Math.max(acc, total - acc);
      if (mx < bestMax) (bestMax = mx), (best = k);
    }
    if (best < 0) {
      l.cur.style.fontSize = (l.baseFont * avail) / w + "px"; // one huge word: shrink only
      return;
    }
    const r1 = el("span", "kst-row", l.cur);
    const r2 = el("span", "kst-row", l.cur);
    l.syls.forEach((s, k) => (k < best ? r1 : r2).appendChild(s.el));
    // trailing/leading spaces at the break would offset the centring
    for (const c of l.syls[best - 1].el.children) c.textContent = (c.textContent ?? "").trimEnd();
    for (const c of l.syls[best].el.children) c.textContent = (c.textContent ?? "").trimStart();
    l.cur.classList.add("kst-two");
    const byW = avail / bestMax;
    const byH = room / (2 * 1.12 * l.baseFont);
    const k = Math.min(1, byW, byH);
    if (k < 1) l.cur.style.fontSize = l.baseFont * k + "px";
  }

  private updateDom(now: number, dt: number) {
    // lyrics
    for (const l of this.lanes) {
      const li = this.currentLine(l, now);
      if (li !== l.curLine) this.buildLine(l, li);
      for (const s of l.syls) {
        const n = s.note;
        const p = clamp((now - n.start) / Math.max(0.01, n.duration), 0, 1);
        if (Math.abs(p - s.lastP) > 0.004 || (p === 1 && s.lastP !== 1) || (p === 0 && s.lastP !== 0)) {
          if (p <= 0) s.hi.style.visibility = "hidden";
          else {
            s.hi.style.visibility = "visible";
            s.hi.style.clipPath = p >= 1 ? "none" : `inset(-30% ${((1 - p) * 100).toFixed(2)}% -30% -0.4em)`;
          }
          s.lastP = p;
        }
        const act = now >= n.start && now <= n.start + n.duration;
        if (act !== s.active) {
          s.active = act;
          s.el.classList.toggle("kst-act", act);
        }
      }
      // lead-in dots
      let dots = 0;
      const line = l.lines[li];
      let waiting = false;
      if (line) {
        const prevEnd = li > 0 ? l.lines[li - 1].end : Math.min(0, line.start - 99);
        const gap = line.start - prevEnd;
        if (gap > 2.5 && now < line.start) {
          const k = Math.ceil((line.start - now) / LEADIN_STEP);
          dots = k <= 3 ? k : 0;
          waiting = k > 3;
        }
      }
      if (dots !== l.dotsShown) {
        l.dotsShown = dots;
        l.dots.innerHTML = dots ? "<i></i>".repeat(dots) : "";
        l.dots.classList.toggle("kst-dots-on", dots > 0);
      }
      l.lyr.classList.toggle("kst-waiting", waiting);
    }
    // scores
    for (const p of this.prts) {
      const st = p.scorer?.state;
      if (!st) continue;
      p.shown += (st.total - p.shown) * (1 - Math.exp(-dt * 5));
      if (Math.abs(st.total - p.shown) < 1) p.shown = st.total;
      const iv = Math.round(p.shown);
      if (iv !== p.shownInt) {
        p.shownInt = iv;
        p.scoreEl.textContent = fmtNumber(iv);
      }
      if (st.combo !== p.lastCombo) {
        p.lastCombo = st.combo;
        p.comboEl.textContent = st.combo >= 2 ? tx("stage.combo", { n: st.combo }) : "";
        p.comboEl.className = "kst-combo";
        if (st.combo >= 2) {
          void p.comboEl.offsetWidth;
          p.comboEl.className = "kst-combo kst-combo-on kst-combo-bump";
        }
      }
      p.card.classList.toggle("kst-onpitch", performance.now() - p.lastWall < 140 && p.lastCredit >= 0.5);
    }
    // progress
    const pr = this.endTime > 0 ? clamp(now / this.endTime, 0, 1) : 0;
    if (Math.abs(pr - this.progressShown) > 0.0005) {
      this.progressShown = pr;
      this.progressFill.style.transform = `scaleX(${pr})`;
    }
    // intro card, countdown, skip hint, bg energy
    // intro card: while loading + during the 3 s countdown (also after Restart), never mid-song / in loops
    const introOn = this.phase === "loading" || (this.phase === "countdown" && !this.loop);
    this.intro.classList.toggle("kst-show", introOn);
    let cd = "";
    if (this.phase === "countdown") cd = String(Math.max(1, Math.ceil((this.countdownEnd - performance.now()) / 1000)));
    if (cd !== this.lastCountdownText) {
      this.lastCountdownText = cd;
      this.countdownEl.textContent = cd;
      this.countdownEl.className = "kst-countdown";
      if (cd) {
        void this.countdownEl.offsetWidth;
        this.countdownEl.className = "kst-countdown kst-cd-go";
      }
    }
    this.skipHint.classList.toggle("kst-show", this.phase === "playing" && now > this.lastNoteEnd + 1 && this.endTime - now > 4);
    const glow = Math.round(Math.min(1, 0.15 + this.energy * 0.85 + this.beat.pulse * 0.12) * 1000);
    if (glow !== this.glowShown) {
      this.glowShown = glow;
      this.bgGlow.style.opacity = String(glow / 1000);
    }
    this.updatePractice();
  }
}
