/**
 * KaraOKEY timing editor screen (W6).
 * Layout: header / [lines sidebar | canvas timeline + inspector + live preview] / transport.
 * The canvas runs its own rAF loop and reads everything from refs; React only re-renders on edits.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import type { Song, SongEntry, NoteKind, Line } from "../chart/types";
import { writeUltraStar, lineText } from "../chart";
import type { Player } from "../audio/types";
import type { Platform } from "../platform/types";
import {
  History,
  acceptNotes,
  copyLinesToTrack,
  moveLine,
  otherTrack,
  reviewProgress,
  reviewQueue,
  reviewWindow,
  snapPitchToF0,
  snapStartsToOnsets,
  stretchLine,
  switchTrack,
  applyTaps,
  applyToRepeats,
  changedLines,
  cloneSong,
  deleteNotes,
  ensureBeatResolution,
  snapToSaved,
  findRepeats,
  getNote,
  isUncertain,
  joinNext,
  lineAtTime,
  lineHasUncertain,
  linesOf,
  moveLineBreak,
  moveNotes,
  nextRef,
  nextUncertain,
  refKey,
  resizeNotes,
  sameRef,
  setKind,
  setText,
  shiftAll,
  splitNote,
  toggleBreakBefore,
  trustWords,
  withWordConfidence,
  type EditState,
  type F0Curve,
  type NoteRef,
  type Tap,
} from "./model";
import {
  boxSelect,
  computeLayout,
  drawEditor,
  drawPreview,
  fmtTime,
  hitTest,
  miniT,
  noteName,
  pitchRange,
  tx,
  xt,
  type Layout,
  type SpectroView,
  type View,
} from "./render";
import { ROWS_PER_SEMI, SPEC_HI, f0ForSpans, spectroPalette, type Spectrogram } from "./spectrogram";
import { computeOnsets, computePeaks, snapTo, type Peaks } from "./waveform";
import { createPlayer, decodeMono, getPlatform } from "./deps";
import { shortcuts } from "./shortcuts";
import "./editor.css";
import { t as tr, useT, hasKey, type MsgKey } from "../i18n";

export interface EditorScreenProps {
  entry: SongEntry;
  onClose(saved?: SongEntry): void;
  /** override for the dev harness / tests (defaults to src/platform) */
  platform?: Platform;
  /** override for the dev harness / tests (defaults to the W3 audio engine) */
  createPlayer?: () => Player;
}

const SPEEDS = [0.5, 0.75, 1];

type Drag =
  | {
      type: "note";
      base: EditState;
      refs: NoteRef[];
      anchor: NoteRef;
      part: "body" | "start" | "end";
      zone: "roll" | "chips";
      x0: number;
      y0: number;
      moved: boolean;
      pushed: boolean;
      additive: boolean;
    }
  | { type: "ruler"; x0: number; t0: number; moved: boolean }
  | {
      type: "line";
      line: number;
      part: "body" | "start" | "end";
      base: EditState;
      x0: number;
      moved: boolean;
      pushed: boolean;
      /** live readout drawn next to the dragged line ("+0.25 s", "×1.20") */
      label?: string;
    }
  | { type: "minimap" }
  | { type: "box"; x0: number; y0: number; x1: number; y1: number; add: boolean; baseSel: NoteRef[] };

interface TapSession {
  base: EditState;
  from: NoteRef;
  taps: Tap[];
  down: number | null;
}

/** Spectrograms survive closing / reopening the editor within a session (keyed by song id + file). */
const spectroCache = new Map<string, SpectroView>();
const SPEC_TILE = 2048;

/** Spectrogram grid -> canvas tiles coloured with the editor palette. */
function spectroTiles(sp: Spectrogram): SpectroView {
  const lut = spectroPalette();
  const tiles: CanvasImageSource[] = [];
  for (let c0 = 0; c0 < sp.cols; c0 += SPEC_TILE) {
    const w = Math.min(SPEC_TILE, sp.cols - c0);
    const cv = document.createElement("canvas");
    cv.width = w;
    cv.height = sp.rows;
    const g = cv.getContext("2d")!;
    const img = g.createImageData(w, sp.rows);
    const px = img.data;
    for (let r = 0; r < sp.rows; r++) {
      const row = r * sp.cols + c0;
      const o = r * w * 4;
      for (let c = 0; c < w; c++) {
        const v = sp.data[row + c] * 4;
        const q = o + c * 4;
        px[q] = lut[v];
        px[q + 1] = lut[v + 1];
        px[q + 2] = lut[v + 2];
        px[q + 3] = lut[v + 3];
      }
    }
    g.putImageData(img, 0, 0);
    tiles.push(cv);
  }
  return { hop: sp.hop, cols: sp.cols, rows: sp.rows, hi: SPEC_HI, perSemi: ROWS_PER_SEMI, tileW: SPEC_TILE, tiles, progress: 1 };
}

/** Pitch window for the edited track, widened to keep the other duet track's notes in view. */
function displayRange(song: Song, track: number): [number, number] {
  const r = pitchRange(song, track);
  const o = otherTrack(song, track);
  if (o === null) return r;
  const q = pitchRange(song, o);
  return [Math.min(r[0], q[0]), Math.max(r[1], q[1])];
}

function remPx(): number {
  return parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
}

function sectionLabels(lines: Line[], entry: SongEntry): (string | undefined)[] {
  const secs = [...(entry.analysis?.sections ?? [])].sort((a, b) => a.start - b.start);
  let prev: string | undefined;
  return lines.map((l) => {
    let name = l.section;
    if (!name && secs.length) {
      for (const s of secs) if (s.start <= l.start + 0.05) name = s.name;
    }
    const show = name && name !== prev ? name : undefined;
    prev = name ?? prev;
    return show;
  });
}

export function EditorScreen(props: EditorScreenProps) {
  useT(); // re-render on language change
  const { entry, onClose } = props;

  /* ---------------------------------------------------------------- model */
  const hist = useRef<History<EditState> | null>(null);
  if (!hist.current) {
    const song = withWordConfidence(cloneSong(entry.song), entry.analysis?.words);
    hist.current = new History<EditState>({ song, track: 0, sel: [] });
  }
  const H = hist.current;
  const [, setRev] = useState(0);
  const bump = useCallback(() => setRev((r) => r + 1), []);
  const st = H.present;
  const savedSong = useRef<Song>(H.present.song);
  const openSong = useRef<Song>(H.present.song);
  const lastSaved = useRef<SongEntry | undefined>(undefined);
  const dirty = st.song !== savedSong.current;
  const lastCommit = useRef<{ key: string; at: number }>({ key: "", at: 0 });

  /* ---------------------------------------------------------------- ui state */
  const [snap, setSnap] = useState(true);
  const [loop, setLoop] = useState(false);
  const [tapMode, setTapMode] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [guideVol, setGuideVol] = useState(0.8);
  const [backingVol, setBackingVol] = useState(0.6);
  const [help, setHelp] = useState(false);
  const [shiftOpen, setShiftOpen] = useState(false);
  const [shiftMs, setShiftMs] = useState(0);
  const [confirmClose, setConfirmClose] = useState(false);
  const [editing, setEditing] = useState<{ ref: NoteRef; value: string } | null>(null);
  const [toast, setToast] = useState<{ msg: string; kind?: "ok" | "err" } | null>(null);
  const [focusLine, setFocusLine] = useState(0);
  const [lastEdited, setLastEdited] = useState<number | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [playing, setPlaying] = useState(false);
  const [audioState, setAudioState] = useState<"loading" | "ready" | "none">("loading");
  const [pfKind, setPfKind] = useState<Platform["kind"] | null>(null);
  const [showSpectro, setShowSpectro] = useState(false);
  const [specState, setSpecState] = useState<"idle" | "computing" | "ready" | "none">("idle");
  /** "Review uncertain" mode: uncertain-note count when it started */
  const [review, setReview] = useState<{ total: number } | null>(null);

  /* ---------------------------------------------------------------- refs */
  const platformRef = useRef<Platform | null>(null);
  const playerRef = useRef<Player | null>(null);
  const peaksRef = useRef<Peaks | null>(null);
  const onsetsRef = useRef<number[]>([]);
  const viewRef = useRef<View>({ t0: 0, pps: 120 });
  const layoutRef = useRef<Layout | null>(null);
  const rangeRef = useRef<[number, number]>(displayRange(st.song, st.track));
  const samplesRef = useRef<{ samples: Float32Array; sampleRate: number; file: string } | null>(null);
  const spectroRef = useRef<SpectroView | null>(null);
  const workerRef = useRef<Worker | null>(null);
  const hoverHandleRef = useRef<{ line: number; part: "start" | "end" | "body" } | null>(null);
  const reviewRef = useRef<{ start: number; end: number } | null>(null);
  const dragRef = useRef<Drag | null>(null);
  const hoverRef = useRef<string | null>(null);
  const tapRef = useRef<TapSession | null>(null);
  const stopAtRef = useRef<number | null>(null);
  const loopLineRef = useRef<number | null>(null);
  const focusRef = useRef(0);
  const playingRef = useRef(false);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const previewRef = useRef<HTMLCanvasElement>(null);
  const timeRef = useRef<HTMLSpanElement>(null);
  const sideRef = useRef<HTMLDivElement>(null);
  const sizeRef = useRef({ w: 800, h: 500, pw: 400, ph: 140 });
  const toastTimer = useRef<number | undefined>(undefined);

  const f0 = useMemo(() => {
    const a = entry.analysis?.f0;
    if (!a?.hz?.length) return null;
    const midi = new Float32Array(a.hz.length);
    for (let i = 0; i < a.hz.length; i++) midi[i] = a.hz[i] > 0 ? 69 + 12 * Math.log2(a.hz[i] / 440) : NaN;
    return { hop: a.hopSec, midi };
  }, [entry.analysis]);

  const songEnd = useMemo(() => {
    let e = 0;
    for (const t of st.song.tracks) for (const l of t.lines) e = Math.max(e, l.end);
    return Math.max(e + 3, entry.analysis?.durationSec ?? 0);
  }, [st.song, entry.analysis]);

  const flash = useCallback((msg: string, kind?: "ok" | "err") => {
    setToast({ msg, kind });
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 2600);
  }, []);

  /* keep the pitch window stable; only grow it when notes leave it */
  {
    const [lo, hi] = displayRange(st.song, st.track);
    const r = rangeRef.current;
    if (lo < r[0] || hi > r[1]) rangeRef.current = [Math.min(lo, r[0]), Math.max(hi, r[1])];
  }

  /* live mirror of state for the rAF loop and global key handlers */
  const live = useRef({ snap, loop, tapMode, speed, focusLine, f0, songEnd, showSpectro, review });
  live.current = { snap, loop, tapMode, speed, focusLine, f0, songEnd, showSpectro, review };

  /* ---------------------------------------------------------------- commits */
  const commit = useCallback(
    (next: EditState, coalesce?: string) => {
      if (next === H.present) return;
      const now = performance.now();
      if (coalesce && lastCommit.current.key === coalesce && now - lastCommit.current.at < 900) H.replace(next);
      else H.push(next);
      lastCommit.current = { key: coalesce ?? "", at: now };
      if (next.sel[0]) setLastEdited(next.sel[0].line);
      bump();
    },
    [H, bump],
  );
  const select = useCallback(
    (sel: NoteRef[]) => {
      H.replace({ ...H.present, sel });
      lastCommit.current = { key: "", at: 0 };
      bump();
    },
    [H, bump],
  );

  /* ---------------------------------------------------------------- spectrogram (Web Worker, cached per song) */
  const spectroWanted = useRef(false);
  const startSpectro = useCallback(() => {
    spectroWanted.current = true;
    const smp = samplesRef.current;
    if (!smp) return; // starts once the vocal is decoded
    const key = `${entry.id}|${smp.file}`;
    const hit = spectroCache.get(key);
    if (hit) {
      spectroRef.current = hit;
      setSpecState("ready");
      return;
    }
    if (workerRef.current) return;
    setSpecState("computing");
    const hop = 0.01;
    const cols = Math.ceil(smp.samples.length / smp.sampleRate / hop);
    spectroRef.current = { hop, cols, rows: 0, hi: SPEC_HI, perSemi: ROWS_PER_SEMI, tileW: SPEC_TILE, tiles: [], progress: 0 };
    let w: Worker;
    try {
      w = new Worker(new URL("./spectro.worker.ts", import.meta.url), { type: "module" });
    } catch (e) {
      console.warn("[editor] spectrogram worker unavailable", e);
      setSpecState("none");
      return;
    }
    workerRef.current = w;
    w.onmessage = (ev: MessageEvent<{ progress?: number; spec?: Spectrogram; error?: string; ms?: number }>) => {
      const m = ev.data;
      if (m.progress !== undefined && spectroRef.current) spectroRef.current.progress = Math.min(0.99, m.progress);
      if (m.spec) {
        const view = spectroTiles(m.spec);
        spectroCache.set(key, view);
        spectroRef.current = view;
        setSpecState("ready");
        console.info(`[editor] spectrogram ${m.spec.cols}x${m.spec.rows} in ${Math.round(m.ms ?? 0)} ms`);
      }
      if (m.error) {
        console.warn("[editor] spectrogram failed", m.error);
        spectroRef.current = null;
        setSpecState("none");
      }
      if (m.spec || m.error) {
        w.terminate();
        workerRef.current = null;
      }
    };
    // copy: the waveform keeps its own samples for f0
    const copy = smp.samples.slice();
    w.postMessage({ id: 1, samples: copy, sampleRate: smp.sampleRate, hop }, [copy.buffer]);
  }, [entry.id]);

  /* ---------------------------------------------------------------- audio + waveform */
  useEffect(() => {
    let dead = false;
    let player: Player | null = null;
    (async () => {
      const pf = props.platform ?? getPlatform();
      platformRef.current = pf;
      setPfKind(pf.kind);
      try {
        player = props.createPlayer ? props.createPlayer() : createPlayer();
      } catch (e) {
        console.warn("[editor] no audio engine", e);
      }
      if (dead) return player?.dispose();
      playerRef.current = player;
      const h = entry.song.header;
      const url = (n?: string) => (n ? pf.fileUrl(entry, n).catch(() => undefined) : Promise.resolve(undefined));
      try {
        const [audio, instrumental, vocals] = await Promise.all([url(h.audio), url(h.instrumental), url(h.vocals)]);
        if (player && (audio || instrumental || vocals)) {
          const at = clock.current.pos;
          await player.load({ audio, instrumental, vocals });
          if (dead) return;
          player.seek(at);
          setAudioState("ready");
        } else setAudioState("none");
      } catch (e) {
        console.warn("[editor] audio load failed", e);
        if (!dead) setAudioState("none");
      }
      // waveform from the vocal stem (falls back to the full mix)
      const wav = h.vocals || h.audio;
      if (wav) {
        try {
          const buf = await pf.readFile(entry, wav);
          const { samples, sampleRate } = await decodeMono(buf);
          if (dead) return;
          samplesRef.current = { samples, sampleRate, file: wav };
          const p = computePeaks(samples, sampleRate, 0.01);
          peaksRef.current = p;
          onsetsRef.current = computeOnsets(p.rms, p.hop);
        } catch (e) {
          console.warn("[editor] waveform decode failed", e);
        }
      }
      if (!samplesRef.current) setSpecState("none");
      else if (spectroWanted.current) startSpectro();
    })();
    return () => {
      dead = true;
      player?.dispose();
      playerRef.current = null;
      workerRef.current?.terminate();
      workerRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entry.id]);

  useEffect(() => {
    playerRef.current?.setMixer({ guide: guideVol, backing: backingVol });
  }, [guideVol, backingVol, audioState]);
  useEffect(() => {
    playerRef.current?.setRate(speed);
  }, [speed, audioState]);

  /* fallback clock when there is no audio at all */
  const clock = useRef({ playing: false, pos: 0, at: 0, rate: 1 });
  const now = useCallback((): number => {
    const p = playerRef.current;
    if (p && p.duration > 0) return p.now();
    const c = clock.current;
    return c.playing ? c.pos + ((performance.now() - c.at) / 1000) * c.rate : c.pos;
  }, []);
  const isPlaying = useCallback((): boolean => {
    const p = playerRef.current;
    if (p && p.duration > 0) return p.playing;
    return clock.current.playing;
  }, []);
  const play = useCallback(
    (from?: number) => {
      const p = playerRef.current;
      if (p && p.duration > 0) p.play(from);
      else {
        const c = clock.current;
        c.pos = from ?? (c.playing ? now() : c.pos);
        c.at = performance.now();
        c.rate = live.current.speed;
        c.playing = true;
      }
      setPlaying(true);
    },
    [now],
  );
  const pause = useCallback(() => {
    const p = playerRef.current;
    if (p && p.duration > 0) p.pause();
    else {
      const c = clock.current;
      c.pos = now();
      c.playing = false;
    }
    tapRef.current = null;
    stopAtRef.current = null;
    setPlaying(false);
  }, [now]);
  const seek = useCallback(
    (t: number) => {
      const s = Math.max(0, t);
      const p = playerRef.current;
      if (p && p.duration > 0) p.seek(s);
      else {
        const c = clock.current;
        c.pos = s;
        c.at = performance.now();
      }
    },
    [],
  );
  const togglePlay = useCallback(() => (isPlaying() ? pause() : play()), [isPlaying, pause, play]);

  useEffect(() => {
    const c = clock.current;
    if (c.playing) {
      c.pos = now();
      c.at = performance.now();
    }
    c.rate = speed;
  }, [speed, now]);

  /* ---------------------------------------------------------------- view helpers */
  const visibleSec = () => {
    const L = layoutRef.current;
    return L ? (L.w - L.gutter) / viewRef.current.pps : 10;
  };
  const reveal = useCallback((t0: number, t1: number) => {
    const v = viewRef.current;
    const vis = visibleSec();
    if (t1 - t0 > vis * 0.9) v.pps = Math.max(20, ((layoutRef.current?.w ?? 1000) - 80) / (t1 - t0 + 1));
    const vis2 = visibleSec();
    if (t0 < v.t0 + vis2 * 0.05 || t1 > v.t0 + vis2 * 0.95) v.t0 = Math.max(-0.5, t0 - vis2 * 0.2);
  }, []);
  const revealRef = useCallback(
    (r: NoteRef | undefined, song = H.present.song) => {
      if (!r) return;
      const n = getNote(song, H.present.track, r);
      if (n) reveal(n.start, n.start + n.duration);
    },
    [H, reveal],
  );

  const jumpToLine = useCallback(
    (i: number) => {
      const l = linesOf(H.present.song, H.present.track)[i];
      if (!l) return;
      select([{ line: i, note: 0 }]);
      const v = viewRef.current;
      const vis = visibleSec();
      if (l.end - l.start + 2 > vis) v.pps = Math.max(20, ((layoutRef.current?.w ?? 1000) - 80) / (l.end - l.start + 2));
      v.t0 = Math.max(-0.5, l.start - 1);
      seek(l.start - 0.3);
      if (loopLineRef.current !== null) loopLineRef.current = i;
    },
    [H, select, seek],
  );

  /* initial view: first line */
  useEffect(() => {
    const l = linesOf(st.song, st.track)[0];
    if (l) {
      const r = remPx();
      viewRef.current.pps = Math.max(60, (window.innerWidth - 25 * r) / 9);
      viewRef.current.t0 = Math.max(-0.5, l.start - 1.5);
      seek(Math.max(0, l.start - 1));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* ---------------------------------------------------------------- canvas sizing */
  useEffect(() => {
    const wrap = wrapRef.current;
    const pv = previewRef.current;
    if (!wrap || !pv) return;
    const ro = new ResizeObserver(() => {
      const dpr = window.devicePixelRatio || 1;
      const r = wrap.getBoundingClientRect();
      const c = canvasRef.current!;
      c.width = Math.round(r.width * dpr);
      c.height = Math.round(r.height * dpr);
      const pr = pv.parentElement!.getBoundingClientRect();
      pv.width = Math.round(pr.width * dpr);
      pv.height = Math.round(pr.height * dpr);
      sizeRef.current = { w: r.width, h: r.height, pw: pr.width, ph: pr.height };
    });
    ro.observe(wrap);
    ro.observe(pv.parentElement!);
    return () => ro.disconnect();
  }, []);

  /* ---------------------------------------------------------------- rAF loop */
  const stats = useRef({ draw: [] as number[], gap: [] as number[], last: 0 });
  useEffect(() => {
    // test/dev hook: geometry + frame stats (read-only snapshot, nothing here mutates the editor)
    const w = window as unknown as { __keditor?: unknown };
    w.__keditor = {
      stats: () => {
        const avg = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
        const g = stats.current.gap;
        return { drawMs: avg(stats.current.draw), frameMs: avg(g), fps: g.length ? 1000 / avg(g) : 0, maxDrawMs: Math.max(0, ...stats.current.draw) };
      },
      lineHandle: (i: number, part: "start" | "end" | "body" = "start") => {
        const L = layoutRef.current;
        const l = linesOf(H.present.song, H.present.track)[i];
        const c = canvasRef.current;
        if (!L || !l || !c) return null;
        const r = c.getBoundingClientRect();
        const x0 = tx(viewRef.current, L, l.start);
        const x1 = tx(viewRef.current, L, l.end);
        const x = part === "start" ? x0 + 3 : part === "end" ? x1 - 3 : (x0 + x1) / 2;
        return { x: r.left + x, y: r.top + L.stripTop + L.stripH / 2 };
      },
      line: (i: number) => {
        const l = linesOf(H.present.song, H.present.track)[i];
        return l ? { start: l.start, end: l.end, notes: l.notes.map((n) => ({ start: n.start, duration: n.duration, pitch: n.pitch, confidence: n.confidence })) } : null;
      },
      reveal: (t0: number, t1: number) => reveal(t0, t1),
      track: () => H.present.track,
      tracks: () => H.present.song.tracks.length,
    };
    return () => {
      delete w.__keditor;
    };
  }, [H, reveal]);
  useEffect(() => {
    let raf = 0;
    const frame = () => {
      raf = requestAnimationFrame(frame);
      const c = canvasRef.current;
      const pv = previewRef.current;
      if (!c || !pv) return;
      const lv = live.current;
      const state = H.present;
      const lines = linesOf(state.song, state.track);
      let t = now();
      const playingNow = isPlaying();
      if (playingNow !== playingRef.current) {
        playingRef.current = playingNow;
        setPlaying(playingNow);
      }
      // end of audio
      if (playingNow && t > lv.songEnd + 2) pause();
      // play-note stop
      if (stopAtRef.current !== null && playingNow && t >= stopAtRef.current) {
        pause();
        stopAtRef.current = null;
      }
      // review: loop a window around the note under review
      const rw = lv.review ? reviewRef.current : null;
      if (rw && playingNow && (t > rw.end || t < rw.start - 0.5)) {
        seek(rw.start);
        t = rw.start;
      }
      // loop line
      if (!rw && lv.loop && playingNow && loopLineRef.current !== null) {
        const l = lines[loopLineRef.current];
        if (l && (t > l.end + 0.35 || t < l.start - 2.5)) {
          seek(Math.max(0, l.start - 0.6));
          t = Math.max(0, l.start - 0.6);
        }
      }
      const rem = remPx();
      const { w, h, pw, ph } = sizeRef.current;
      const L = computeLayout(w, h, rem, rangeRef.current[0], rangeRef.current[1]);
      layoutRef.current = L;
      const v = viewRef.current;
      // follow playhead
      if (playingNow && !dragRef.current) {
        const vis = (L.w - L.gutter) / v.pps;
        if (t > v.t0 + vis * 0.85 || t < v.t0) v.t0 = Math.max(-0.5, t - vis * 0.15);
      }
      // focus line
      const fl = playingNow ? lineAtTime(state.song, state.track, t) : state.sel[0]?.line ?? lineAtTime(state.song, state.track, t);
      if (fl !== focusRef.current) {
        focusRef.current = fl;
        setFocusLine(fl);
      }
      if (timeRef.current) timeRef.current.textContent = fmtTime(t, 2);
      const dpr = window.devicePixelRatio || 1;
      const ctx = c.getContext("2d")!;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const d = dragRef.current;
      const ll = loopLineRef.current !== null && lv.loop ? lines[loopLineRef.current] : null;
      const t0 = performance.now();
      drawEditor(ctx, {
        song: state.song,
        track: state.track,
        other: otherTrack(state.song, state.track),
        spectro: spectroRef.current,
        showSpectro: lv.showSpectro,
        hoverHandle: d ? null : hoverHandleRef.current,
        dragLine: d?.type === "line" ? d.line : null,
        dragGhost:
          d?.type === "line" && d.moved
            ? (() => {
                const bl = linesOf(d.base.song, d.base.track)[d.line];
                return bl ? { start: bl.start, end: bl.end, label: d.label ?? "" } : null;
              })()
            : null,
        reviewKey: lv.review && state.sel[0] ? refKey(state.sel[0]) : null,
        sel: new Set(state.sel.map(refKey)),
        view: v,
        layout: L,
        rem,
        now: t,
        playing: playingNow,
        peaks: peaksRef.current,
        onsets: onsetsRef.current,
        snap: lv.snap,
        f0: lv.f0,
        loop: rw ?? (ll ? { start: ll.start - 0.6, end: ll.end + 0.35 } : null),
        box: d?.type === "box" ? d : null,
        focusLine: fl,
        tapMode: lv.tapMode,
        tapDown: tapRef.current?.down ?? null,
        hoverKey: hoverRef.current,
        duration: lv.songEnd,
      });
      const pctx = pv.getContext("2d")!;
      pctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      drawPreview(pctx, pw, ph, rem, lines[fl], lines[fl + 1], t);
      // frame stats for the perf check (dev harness / e2e): draw time + frame interval
      const fs = stats.current;
      const fnow = performance.now();
      fs.draw.push(fnow - t0);
      if (fs.last) fs.gap.push(fnow - fs.last);
      fs.last = fnow;
      if (fs.draw.length > 240) fs.draw.shift();
      if (fs.gap.length > 240) fs.gap.shift();
    };
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, [H, now, isPlaying, pause, seek]);

  /* keep the focused line visible in the sidebar */
  useEffect(() => {
    const el = sideRef.current?.querySelector<HTMLElement>(`[data-line="${focusLine}"]`);
    el?.scrollIntoView({ block: "nearest" });
  }, [focusLine]);

  /* ---------------------------------------------------------------- mouse */
  const pos = (e: { clientX: number; clientY: number }) => {
    const r = canvasRef.current!.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };

  const centerOn = (t: number) => {
    const v = viewRef.current;
    const L = layoutRef.current;
    if (!L) return;
    v.t0 = Math.max(-2, t - (L.w - L.gutter) / v.pps / 2);
  };

  const onMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0 || !layoutRef.current) return;
    const { x, y } = pos(e);
    const L = layoutRef.current;
    const v = viewRef.current;
    const S = H.present;
    const hit = hitTest(S.song, S.track, v, L, x, y, remPx());
    if (hit.kind === "ruler") {
      dragRef.current = { type: "ruler", x0: x, t0: v.t0, moved: false };
    } else if (hit.kind === "minimap") {
      dragRef.current = { type: "minimap" };
      centerOn(miniT(L, live.current.songEnd, x));
    } else if (hit.kind === "line") {
      dragRef.current = { type: "line", line: hit.line, part: hit.part, base: S, x0: x, moved: false, pushed: false };
    } else if (hit.kind === "note") {
      const isSel = S.sel.some((r) => sameRef(r, hit.ref));
      if (e.shiftKey || e.ctrlKey || e.metaKey) {
        select(isSel ? S.sel.filter((r) => !sameRef(r, hit.ref)) : [...S.sel, hit.ref]);
        return;
      }
      const sel = isSel ? S.sel : [hit.ref];
      const base = { ...S, sel };
      H.replace(base);
      bump();
      dragRef.current = {
        type: "note",
        base,
        refs: sel,
        anchor: hit.ref,
        part: hit.part,
        zone: hit.zone,
        x0: x,
        y0: y,
        moved: false,
        pushed: false,
        additive: false,
      };
    } else {
      dragRef.current = { type: "box", x0: x, y0: y, x1: x, y1: y, add: e.shiftKey, baseSel: S.sel };
    }
    e.preventDefault();
  };

  useEffect(() => {
    const move = (e: MouseEvent) => {
      const c = canvasRef.current;
      const L = layoutRef.current;
      if (!c || !L) return;
      const { x, y } = pos(e);
      const v = viewRef.current;
      const d = dragRef.current;
      if (!d) {
        if (e.target !== c) return;
        const hit = hitTest(H.present.song, H.present.track, v, L, x, y, remPx());
        hoverRef.current = hit.kind === "note" ? refKey(hit.ref) : null;
        hoverHandleRef.current = hit.kind === "line" ? { line: hit.line, part: hit.part } : null;
        c.style.cursor =
          hit.kind === "note"
            ? hit.part === "body"
              ? hit.zone === "roll"
                ? "grab"
                : "ew-resize"
              : "col-resize"
            : hit.kind === "line"
              ? hit.part === "body"
                ? "grab"
                : e.shiftKey
                  ? "col-resize"
                  : "ew-resize"
              : hit.kind === "ruler" || hit.kind === "minimap"
                ? "pointer"
                : "crosshair";
        return;
      }
      if (d.type === "minimap") {
        centerOn(miniT(L, live.current.songEnd, x));
        return;
      }
      if (d.type === "line") {
        const dx = x - d.x0;
        if (!d.moved && Math.abs(dx) < 3) return;
        d.moved = true;
        const l = linesOf(d.base.song, d.base.track)[d.line];
        if (!l) return;
        let dt = dx / v.pps;
        const stretch = e.shiftKey && d.part !== "body";
        // onset snap on the grabbed edge (body: line start)
        if (live.current.snap && !e.altKey && onsetsRef.current.length) {
          const edge = d.part === "end" ? l.end : l.start;
          const s = snapTo(edge + dt, onsetsRef.current, 9 / v.pps);
          if (s !== null) dt = s - edge;
        }
        const next = stretch
          ? d.part === "start"
            ? stretchLine(d.base, d.line, Math.min(l.start + dt, l.end - 0.05), l.end)
            : stretchLine(d.base, d.line, l.start, Math.max(l.end + dt, l.start + 0.05))
          : moveLine(d.base, d.line, dt);
        if (!d.pushed) {
          H.push(next);
          d.pushed = true;
        } else H.replace(next);
        const span = l.end - l.start;
        d.label = stretch
          ? `×${((span + (d.part === "end" ? dt : -dt)) / span).toFixed(2)}  ${Math.round(span * 1000)} → ${Math.round((span + (d.part === "end" ? dt : -dt)) * 1000)} ms`
          : `${dt >= 0 ? "+" : "−"}${Math.abs(dt).toFixed(3)} s`;
        c.style.cursor = stretch ? "col-resize" : "grabbing";
        return;
      }
      if (d.type === "ruler") {
        if (Math.abs(x - d.x0) > 3) d.moved = true;
        if (d.moved) v.t0 = d.t0 - (x - d.x0) / v.pps;
        return;
      }
      if (d.type === "box") {
        d.x1 = x;
        d.y1 = y;
        return;
      }
      const dx = x - d.x0;
      const dy = y - d.y0;
      if (!d.moved && Math.abs(dx) < 3 && Math.abs(dy) < 3) return;
      d.moved = true;
      let dt = dx / v.pps;
      const dp = d.part === "body" && d.zone === "roll" ? -Math.round(dy / L.rowH) : 0;
      const an = getNote(d.base.song, d.base.track, d.anchor);
      if (live.current.snap && !e.altKey && an && onsetsRef.current.length) {
        const tol = 9 / v.pps;
        const ons = onsetsRef.current;
        if (d.part === "end") {
          const s = snapTo(an.start + an.duration + dt, ons, tol);
          if (s !== null) dt = s - an.start - an.duration;
        } else {
          const s = snapTo(an.start + dt, ons, tol);
          if (s !== null) dt = s - an.start;
        }
      }
      const next = d.part === "body" ? moveNotes(d.base, d.refs, dt, dp) : resizeNotes(d.base, d.refs, d.part, dt);
      if (!d.pushed) {
        H.push(next);
        d.pushed = true;
      } else H.replace(next);
      c.style.cursor = d.part === "body" ? "grabbing" : "col-resize";
    };
    const up = (e: MouseEvent) => {
      const d = dragRef.current;
      if (!d) return;
      dragRef.current = null;
      const L = layoutRef.current;
      if (!L) return;
      const { x } = pos(e);
      const v = viewRef.current;
      if (d.type === "ruler") {
        if (!d.moved) seek(xt(v, L, x));
        return;
      }
      if (d.type === "minimap") return;
      if (d.type === "line") {
        if (!d.moved) {
          const l = linesOf(H.present.song, H.present.track)[d.line];
          if (l) select(l.notes.map((_, i) => ({ line: d.line, note: i })));
        } else {
          lastCommit.current = { key: "", at: 0 };
          setLastEdited(d.line);
          bump();
        }
        return;
      }
      if (d.type === "box") {
        if (Math.abs(d.x1 - d.x0) < 4 && Math.abs(d.y1 - d.y0) < 4) {
          if (!d.add) select([]);
          seek(xt(v, L, d.x0));
        } else {
          const found = boxSelect(H.present.song, H.present.track, v, L, d);
          const keys = new Set(d.add ? d.baseSel.map(refKey) : []);
          const merged = d.add ? [...d.baseSel] : [];
          for (const r of found) if (!keys.has(refKey(r))) merged.push(r);
          merged.sort((a, b) => a.line - b.line || a.note - b.note);
          select(merged);
        }
        return;
      }
      if (!d.moved) {
        if (d.refs.length > 1) select([d.anchor]);
        return;
      }
      lastCommit.current = { key: "", at: 0 };
      if (H.present.sel[0]) setLastEdited(H.present.sel[0].line);
      bump();
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
    return () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
    };
  }, [H, bump, select, seek]);

  /* wheel: Ctrl = zoom around cursor, else scroll */
  useEffect(() => {
    const c = canvasRef.current;
    if (!c) return;
    const wheel = (e: WheelEvent) => {
      const L = layoutRef.current;
      if (!L) return;
      e.preventDefault();
      const v = viewRef.current;
      const { x } = pos(e);
      if (e.ctrlKey || e.metaKey) {
        const t = xt(v, L, x);
        v.pps = Math.max(15, Math.min(2500, v.pps * Math.exp(-e.deltaY * 0.0018)));
        v.t0 = t - (x - L.gutter) / v.pps;
      } else {
        const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
        v.t0 = Math.max(-2, v.t0 + delta / v.pps);
      }
    };
    c.addEventListener("wheel", wheel, { passive: false });
    return () => c.removeEventListener("wheel", wheel);
  }, []);

  /* ---------------------------------------------------------------- actions */
  const sel = st.sel;
  const first = sel[0];

  const startEdit = useCallback(
    (r?: NoteRef) => {
      const ref = r ?? H.present.sel[0];
      if (!ref) return;
      const n = getNote(H.present.song, H.present.track, ref);
      if (!n) return;
      revealRef(ref);
      if (!H.present.sel.some((x) => sameRef(x, ref))) select([ref]);
      setEditing({ ref, value: n.text });
    },
    [H, revealRef, select],
  );

  const doSave = useCallback(async (): Promise<SongEntry | undefined> => {
    const pf = platformRef.current;
    if (!pf) return;
    const song = H.present.song;
    try {
      setBusy(tr("ed.saving"));
      // keep ms edits that are finer than one UltraStar beat, and show exactly the times the file holds
      const out = snapToSaved(ensureBeatResolution(song));
      writeUltraStar(out); // validates the chart serialises before touching disk
      const saved: SongEntry = {
        ...entry,
        song: out,
        status: "ready",
        analysis: entry.analysis ? trustWords(entry.analysis, song) : undefined,
        meta: { ...entry.meta, edited: true },
      };
      await pf.saveSong(saved);
      if (H.present.song === song) {
        // what you see after saving == what a reload shows (no undo step: same edit, on the grid)
        if (out !== song) H.replace({ ...H.present, song: out });
        savedSong.current = out;
      } else savedSong.current = song;
      lastSaved.current = saved;
      bump();
      flash(tr("ed.saved"), "ok");
      return saved;
    } catch (e) {
      console.error(e);
      flash(tr("ed.saveFailed", { error: e instanceof Error ? e.message : String(e) }), "err");
    } finally {
      setBusy(null);
    }
  }, [H, entry, bump, flash]);

  const doRepitch = useCallback(async () => {
    const pf = platformRef.current;
    if (!pf || pf.kind !== "tauri") return;
    const lines = changedLines(openSong.current, H.present.song, H.present.track);
    const saved = H.present.song !== savedSong.current || !lastSaved.current ? await doSave() : lastSaved.current;
    if (!saved) return;
    try {
      setBusy(lines.length ? tr("ed.repitchingN", { count: lines.length }) : tr("ed.repitchingAll"));
      const res = await pf.repitch(saved, lines.length ? lines : undefined);
      const song = withWordConfidence(res.song, res.analysis?.words);
      H.push({ ...H.present, song, sel: [] });
      savedSong.current = song;
      lastSaved.current = res;
      bump();
      flash(tr("ed.repitched"), "ok");
    } catch (e) {
      flash(tr("ed.repitchFailed", { error: e instanceof Error ? e.message : String(e) }), "err");
    } finally {
      setBusy(null);
    }
  }, [H, doSave, bump, flash]);

  const requestClose = useCallback(() => {
    if (H.present.song !== savedSong.current) setConfirmClose(true);
    else {
      pause();
      onClose(lastSaved.current);
    }
  }, [H, onClose, pause]);

  const undo = useCallback(() => {
    if (H.undo()) {
      lastCommit.current = { key: "", at: 0 };
      bump();
    }
  }, [H, bump]);
  const redo = useCallback(() => {
    if (H.redo()) {
      lastCommit.current = { key: "", at: 0 };
      bump();
    }
  }, [H, bump]);

  const kind = useCallback((k: NoteKind) => commit(setKind(H.present, H.present.sel, k)), [H, commit]);

  const toggleLoop = useCallback(() => {
    setLoop((on) => {
      if (on) {
        loopLineRef.current = null;
        return false;
      }
      const S = H.present;
      const li = S.sel[0]?.line ?? lineAtTime(S.song, S.track, now());
      loopLineRef.current = li;
      const l = linesOf(S.song, S.track)[li];
      if (l && !isPlaying()) play(Math.max(0, l.start - 0.6));
      return true;
    });
  }, [H, now, isPlaying, play]);

  const toggleTap = useCallback(() => {
    setTapMode((on) => {
      tapRef.current = null;
      if (!on) flash(tr("ed.tapHint"));
      return !on;
    });
  }, [flash]);

  const playNote = useCallback(() => {
    const S = H.present;
    const r = S.sel[0];
    if (!r) return;
    const n = getNote(S.song, S.track, r);
    const last = getNote(S.song, S.track, S.sel[S.sel.length - 1]) ?? n;
    if (!n || !last) return;
    play(Math.max(0, n.start - 0.12));
    stopAtRef.current = last.start + last.duration + 0.08;
  }, [H, play]);

  /* ---------------------------------------------------------------- duets */
  const toTrack = useCallback(
    (i: number) => {
      const next = switchTrack(H.present, i);
      if (next === H.present) return;
      H.replace(next);
      rangeRef.current = displayRange(next.song, i);
      setLastEdited(null);
      bump();
    },
    [H, bump],
  );
  const copyToOther = useCallback(() => {
    const S = H.present;
    const idx = S.sel.length ? [...new Set(S.sel.map((r) => r.line))] : [focusRef.current];
    const to = otherTrack(S.song, S.track) ?? 1;
    const next = copyLinesToTrack(S, idx, to);
    if (next === S) return;
    commit(next);
    rangeRef.current = displayRange(next.song, S.track);
    const name = next.song.tracks[to]?.name || `P${to + 1}`;
    flash(tr("ed.copied", { what: idx.length > 1 ? tr("common.lines", { count: idx.length }) : tr("stage.line", { n: idx[0] + 1 }), name }), "ok");
  }, [H, commit, flash]);

  const toggleSpectro = useCallback(() => {
    setShowSpectro((on) => {
      if (!on) startSpectro();
      return !on;
    });
  }, [startSpectro]);

  /* ---------------------------------------------------------------- snap to melody / onsets */
  const snapMelody = useCallback(() => {
    const S = H.present;
    const refs = S.sel.length
      ? S.sel
      : (linesOf(S.song, S.track)[focusRef.current]?.notes.map((_, i) => ({ line: focusRef.current, note: i })) ?? []);
    if (!refs.length) return;
    let curve: F0Curve | null = live.current.f0;
    let source = tr("ed.srcAnalysis");
    if (!curve) {
      const smp = samplesRef.current;
      if (!smp) {
        flash(tr("ed.noRefVocal"), "err");
        return;
      }
      const spans = refs
        .map((r) => getNote(S.song, S.track, r))
        .filter((n): n is NonNullable<typeof n> => !!n)
        .map((n) => ({ start: n.start, end: n.start + n.duration }));
      curve = f0ForSpans(smp.samples, smp.sampleRate, spans);
      source = tr("ed.srcVocal");
    }
    const { state, changed } = snapPitchToF0(S, refs, curve);
    commit({ ...state, sel: S.sel.length ? state.sel : S.sel });
    flash(changed ? tr("ed.snappedMelody", { changed, count: refs.length, source }) : tr("ed.melodyMatches", { source }), "ok");
  }, [H, commit, flash]);
  const snapOnsets = useCallback(() => {
    const S = H.present;
    if (!S.sel.length) return;
    if (!onsetsRef.current.length) {
      flash(tr("ed.noOnsets"), "err");
      return;
    }
    const { state, changed } = snapStartsToOnsets(S, S.sel, onsetsRef.current, 0.12);
    commit(state);
    flash(tr("ed.snappedOnsets", { changed, count: S.sel.length }), "ok");
  }, [H, commit, flash]);

  /* ---------------------------------------------------------------- review uncertain */
  const reviewGo = useCallback(
    (r: NoteRef | null, song = H.present.song) => {
      const n = r && getNote(song, H.present.track, r);
      if (!r || !n) return false;
      select([r]);
      revealRef(r, song);
      const w = reviewWindow(n);
      reviewRef.current = w;
      play(w.start);
      return true;
    },
    [H, select, revealRef, play],
  );
  const exitReview = useCallback(
    (msg?: string) => {
      reviewRef.current = null;
      setReview(null);
      pause();
      if (msg) flash(msg, "ok");
    },
    [pause, flash],
  );
  const startReview = useCallback(() => {
    const S = H.present;
    const q = reviewQueue(S.song, S.track);
    if (!q.length) {
      flash(tr("ed.noUncertainReview"), "ok");
      return;
    }
    setTapMode(false);
    setLoop(false);
    loopLineRef.current = null;
    setReview({ total: q.length });
    const from = S.sel[0] && q.some((r) => sameRef(r, S.sel[0])) ? S.sel[0] : q[0];
    reviewGo(from);
  }, [H, flash, reviewGo]);
  const reviewNext = useCallback(
    (accept: boolean) => {
      const total = live.current.review?.total ?? 0;
      let S = H.present;
      const cur = S.sel[0];
      if (accept && cur) {
        S = acceptNotes(S, [cur]);
        commit(S);
      }
      const nx = nextUncertain(S.song, S.track, cur ?? null);
      const p = reviewProgress(S.song, S.track, total);
      if (!nx || (accept && sameRef(nx, cur))) exitReview(tr("ed.reviewComplete", { done: p.done, total: p.total }));
      else reviewGo(nx, S.song);
    },
    [H, commit, exitReview, reviewGo],
  );
  const reviewAdjust = useCallback(
    (next: EditState, key: string) => {
      commit(next, key);
      const n = next.sel[0] && getNote(next.song, next.track, next.sel[0]);
      if (n) reviewRef.current = reviewWindow(n);
    },
    [commit],
  );

  const nextNoteAfter = (t: number): NoteRef | null => {
    const lines = linesOf(H.present.song, H.present.track);
    for (let li = 0; li < lines.length; li++)
      for (let ni = 0; ni < lines[li].notes.length; ni++) {
        const n = lines[li].notes[ni];
        if (n.start + n.duration > t) return { line: li, note: ni };
      }
    return null;
  };

  /* ---------------------------------------------------------------- keyboard */
  const keyDown = useRef<(e: KeyboardEvent) => void>(() => {});
  const keyUp = useRef<(e: KeyboardEvent) => void>(() => {});
  keyDown.current = (e: KeyboardEvent) => {
    const tgt = e.target as HTMLElement | null;
    if (tgt && (tgt.tagName === "INPUT" || tgt.tagName === "TEXTAREA" || tgt.isContentEditable)) return;
    if (editing || shiftOpen || confirmClose) return;
    const k = e.key;
    if (help) {
      // the cheat-sheet is a dialog: its buttons keep focus (Tab stays inside it)
      if (k === "Escape" || k === "?") {
        setHelp(false);
        e.preventDefault();
      }
      return;
    }
    if (tgt && tgt.tagName === "BUTTON") tgt.blur(); // keys belong to the editor, not the last clicked button
    const ctrl = e.ctrlKey || e.metaKey;
    const S = H.present;
    let handled = true;
    const lowered = k.length === 1 ? k.toLowerCase() : k;
    if (live.current.review && !ctrl) {
      const cur = S.sel[0];
      let used = true;
      if (k === "Enter") reviewNext(true);
      else if (k === "Tab") reviewNext(false);
      else if (k === "Escape") exitReview();
      else if (k === " ") {
        if (!e.repeat) {
          if (isPlaying()) pause();
          else play(reviewRef.current?.start);
        }
      } else if (!cur) used = false;
      else if (k === "ArrowLeft" || k === "ArrowRight") {
        const dir = k === "ArrowLeft" ? -1 : 1;
        const step = e.altKey ? 0.001 : 0.01;
        if (e.shiftKey) reviewAdjust(resizeNotes(S, [cur], "end", dir * step), "rv-len");
        else reviewAdjust(moveNotes(S, [cur], dir * step), "rv-nudge");
      } else if (k === "ArrowUp" || k === "ArrowDown") reviewAdjust(moveNotes(S, [cur], 0, k === "ArrowUp" ? 1 : -1), "rv-pitch");
      else used = false;
      if (used) {
        e.preventDefault();
        return;
      }
    }
    if (ctrl && lowered === "s") void doSave();
    else if (ctrl && lowered === "z" && e.shiftKey) redo();
    else if (ctrl && lowered === "z") undo();
    else if (ctrl && lowered === "y") redo();
    else if (ctrl && lowered === "a") {
      const li = S.sel[0]?.line ?? focusRef.current;
      const l = linesOf(S.song, S.track)[li];
      if (l) select(l.notes.map((_, i) => ({ line: li, note: i })));
    } else if (k === " ") {
      if (e.repeat) {
        e.preventDefault();
        return;
      }
      if (live.current.tapMode) {
        if (!isPlaying()) {
          const from = S.sel[0] ?? nextNoteAfter(now());
          if (!from) return;
          const n = getNote(S.song, S.track, from)!;
          tapRef.current = { base: S, from, taps: [], down: null };
          play(S.sel[0] ? Math.max(0, n.start - 2) : now());
        } else {
          if (!tapRef.current) {
            const from = nextNoteAfter(now() - 0.3);
            if (!from) return;
            tapRef.current = { base: S, from, taps: [], down: null };
          }
          tapRef.current.down = now();
        }
      } else togglePlay();
    } else if (k === "ArrowLeft" || k === "ArrowRight") {
      const dir = k === "ArrowLeft" ? -1 : 1;
      if (!S.sel.length) {
        const r = nextNoteAfter(now());
        if (r) select([r]);
      } else if (e.shiftKey && !ctrl) {
        const step = e.altKey ? 0.001 : 0.01;
        commit(moveNotes(S, S.sel, dir * step), "nudge");
      } else if (ctrl) commit(resizeNotes(S, S.sel, "start", dir * 0.01), "rs");
      else if (e.altKey) commit(resizeNotes(S, S.sel, "end", dir * 0.01), "re");
      else {
        const base = dir < 0 ? S.sel[0] : S.sel[S.sel.length - 1];
        const r = nextRef(S.song, S.track, base, dir as 1 | -1);
        if (r) {
          select([r]);
          revealRef(r);
        }
      }
    } else if (k === "ArrowUp" || k === "ArrowDown") {
      const dir = k === "ArrowUp" ? 1 : -1;
      if (ctrl && S.sel.length) commit(moveNotes(S, S.sel, 0, dir), "pitch");
      else if (!ctrl) {
        const li = S.sel.length ? S.sel[0].line - dir : focusRef.current;
        if (li >= 0 && li < linesOf(S.song, S.track).length) jumpToLine(li);
      } else handled = false;
    } else if (k === "Tab") {
      const o = otherTrack(S.song, S.track);
      if (o !== null) {
        toTrack(o);
        flash(tr("ed.editing", { name: S.song.tracks[o].name || `P${o + 1}` }));
      } else flash(tr("ed.soloSong"));
    } else if (ctrl || e.altKey) handled = false;
    else if (lowered === "d") copyToOther();
    else if (lowered === "v") toggleSpectro();
    else if (lowered === "m") snapMelody();
    else if (lowered === "o" && e.shiftKey) snapOnsets();
    else if (k === "U") startReview();
    else if (lowered === "g") kind("golden");
    else if (lowered === "f") kind("freestyle");
    else if (lowered === "r") kind("rap");
    else if (lowered === "n") commit(setKind(S, S.sel.filter((r) => getNote(S.song, S.track, r)?.kind !== "normal"), "normal"));
    else if (lowered === "u") {
      const r = nextUncertain(S.song, S.track, S.sel[S.sel.length - 1] ?? null);
      if (r) {
        select([r]);
        revealRef(r);
        const n = getNote(S.song, S.track, r)!;
        if (!isPlaying()) seek(Math.max(0, n.start - 0.5));
      } else flash(tr("ed.noUncertainLeft"), "ok");
    } else if (lowered === "s" && S.sel.length) {
      const t = now();
      commit(splitNote(S, S.sel[0], t));
    } else if (lowered === "j" && S.sel.length) commit(joinNext(S, S.sel[0]));
    else if (lowered === "b" && S.sel.length) commit(toggleBreakBefore(S, S.sel[0]));
    else if ((k === "," || k === ".") && S.sel.length) {
      const li = S.sel[0].line;
      commit(moveLineBreak(S, li, k === "," ? -1 : 1));
    } else if (k === "Enter") startEdit();
    else if ((k === "Delete" || k === "Backspace") && S.sel.length) commit(deleteNotes(S, S.sel));
    else if (lowered === "t") toggleTap();
    else if (lowered === "l") toggleLoop();
    else if (lowered === "o") setSnap((s) => !s);
    else if (lowered === "p") playNote();
    else if (k === "[" || k === "]") {
      const i = SPEEDS.indexOf(live.current.speed);
      setSpeed(SPEEDS[Math.max(0, Math.min(SPEEDS.length - 1, i + (k === "[" ? -1 : 1)))]);
    } else if (k === "=" || k === "+" || k === "-") {
      const v = viewRef.current;
      const L = layoutRef.current;
      const center = L ? xt(v, L, (L.gutter + L.w) / 2) : v.t0;
      v.pps = Math.max(15, Math.min(2500, v.pps * (k === "-" ? 1 / 1.4 : 1.4)));
      if (L) v.t0 = center - (L.w - L.gutter) / 2 / v.pps;
    } else if (k === "Home") seek(0);
    else if (k === "?") setHelp(true);
    else if (k === "Escape") {
      if (isPlaying() && live.current.tapMode) pause();
      else if (S.sel.length) select([]);
      else requestClose(); // nothing left to clear: Esc goes back (asks first when there are unsaved edits)
    } else handled = false;
    if (handled) e.preventDefault();
  };
  keyUp.current = (e: KeyboardEvent) => {
    if (e.key !== " ") return;
    const ts = tapRef.current;
    if (!ts || ts.down === null) return;
    ts.taps.push({ down: ts.down, up: now() });
    ts.down = null;
    const next = applyTaps(ts.base, ts.from, ts.taps);
    if (ts.taps.length === 1) H.push(next);
    else H.replace(next);
    lastCommit.current = { key: "", at: 0 };
    if (next.sel[0]) setLastEdited(next.sel[0].line);
    bump();
    e.preventDefault();
  };
  useEffect(() => {
    const d = (e: KeyboardEvent) => keyDown.current(e);
    const u = (e: KeyboardEvent) => keyUp.current(e);
    window.addEventListener("keydown", d);
    window.addEventListener("keyup", u);
    return () => {
      window.removeEventListener("keydown", d);
      window.removeEventListener("keyup", u);
    };
  }, []);

  /* warn the browser/tab when closing with unsaved changes */
  useEffect(() => {
    const h = (e: BeforeUnloadEvent) => {
      if (H.present.song !== savedSong.current) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", h);
    return () => window.removeEventListener("beforeunload", h);
  }, [H]);

  /* ---------------------------------------------------------------- derived */
  const lines = linesOf(st.song, st.track);
  const sections = useMemo(() => sectionLabels(lines, entry), [lines, entry]);
  const uncertainCount = useMemo(() => lines.reduce((a, l) => a + l.notes.filter(isUncertain).length, 0), [lines]);
  const reviewDone = review ? reviewProgress(st.song, st.track, review.total).done : 0;
  const repeats = useMemo(
    () => (lastEdited !== null ? findRepeats(st.song, st.track, lastEdited) : []),
    [st.song, st.track, lastEdited],
  );
  const selNotes = sel.map((r) => getNote(st.song, st.track, r)).filter((n): n is NonNullable<typeof n> => !!n);
  const one = selNotes.length === 1 ? selNotes[0] : null;

  /* editing overlay position */
  let editStyle: CSSProperties | undefined;
  if (editing && layoutRef.current) {
    const n = getNote(st.song, st.track, editing.ref);
    const L = layoutRef.current;
    if (n) {
      const x = tx(viewRef.current, L, n.start);
      editStyle = {
        left: Math.max(L.gutter, Math.min(L.w - 200, x)),
        top: L.chipsTop + L.chipsH * 0.08,
        height: L.chipsH * 0.84,
        minWidth: Math.max(n.duration * viewRef.current.pps, 140),
      };
    }
  }
  const commitEdit = (moveNext: boolean) => {
    if (!editing) return;
    const S = H.present;
    const n = getNote(S.song, S.track, editing.ref);
    let next = S;
    if (n && n.text !== editing.value) {
      next = setText(S, editing.ref, editing.value);
      commit(next);
    }
    if (moveNext) {
      const r = nextRef(next.song, next.track, editing.ref, 1);
      if (r) {
        select([r]);
        revealRef(r, next.song);
        setEditing({ ref: r, value: getNote(next.song, next.track, r)!.text });
        return;
      }
    }
    setEditing(null);
  };

  /* ---------------------------------------------------------------- render */
  return (
    <div className="ke-root">
      <header className="ke-head">
        <div className="ke-brand">
          <span className="ke-logo">
            Karao<b>KEY</b>
          </span>
          <span className="ke-crumb">{tr("ed.crumb")}</span>
        </div>
        <div className="ke-title">
          <div className="ke-song">{st.song.header.title || tr("ed.untitled")}</div>
          <div className="ke-artist">{st.song.header.artist}</div>
        </div>
        {st.song.tracks.length > 1 && (
          <div className="ke-seg" role="tablist">
            {st.song.tracks.map((t, i) => (
              <button
                key={i}
                className={`${i === st.track ? "on" : ""} trk${i % 2}`}
                onClick={() => toTrack(i)}
                title={tr("ed.switchSinger")}
              >
                {t.name || `P${i + 1}`}
              </button>
            ))}
          </div>
        )}
        <button
          className={`ke-chip ${uncertainCount ? "amber" : "ok"}`}
          onClick={() => keyDown.current(new KeyboardEvent("keydown", { key: "u" }))}
          title={tr("ed.jumpUncertain")}
        >
          <i className="dot" />
          {uncertainCount ? tr("ed.uncertain", { count: uncertainCount }) : tr("ed.allTrusted")}
        </button>
        {uncertainCount > 0 && !review && (
          <button className="ke-btn sm" onClick={startReview} title={tr("ed.reviewTitle")}>
            ▶ {tr("ed.review")}
          </button>
        )}
        <div className="ke-spacer" />
        <div className="ke-group">
          <button className="ke-btn icon" onClick={undo} disabled={!H.canUndo} title={tr("ed.undo")}>
            ↶
          </button>
          <button className="ke-btn icon" onClick={redo} disabled={!H.canRedo} title={tr("ed.redo")}>
            ↷
          </button>
        </div>
        <button className="ke-btn" onClick={() => setShiftOpen(true)} title={tr("ed.shiftAllTitle")}>
          {tr("ed.shiftAll")}
        </button>
        {pfKind === "tauri" && (
          <button className="ke-btn" onClick={() => void doRepitch()} title={tr("ed.repitchTitle")}>
            {tr("ed.repitch")}
          </button>
        )}
        <button className="ke-btn icon" onClick={() => setHelp(true)} title={tr("ed.shortcutsTitle")}>
          ?
        </button>
        <button className="ke-btn primary" onClick={() => void doSave()} disabled={!dirty || !!busy} title={tr("ed.saveTitle")}>
          {dirty ? tr("common.save") : tr("ed.saved")}
        </button>
        <button className="ke-btn" onClick={requestClose} title={tr("ed.closeTitle")}>
          {tr("common.close")}
        </button>
      </header>

      <div className="ke-body">
        <aside className="ke-side" ref={sideRef}>
          <div className="ke-side-head">
            <span>{tr("ed.lines")}</span>
            <span className="ke-mute">{lines.length}</span>
          </div>
          {lines.map((l, i) => {
            const unsure = lineHasUncertain(l);
            return (
              <div key={i}>
                {sections[i] && <div className="ke-section">{sections[i]}</div>}
                <button
                  data-line={i}
                  className={`ke-line ${i === focusLine ? "on" : ""} ${sel.some((r) => r.line === i) ? "sel" : ""}`}
                  onClick={() => jumpToLine(i)}
                >
                  <span className="ke-ln">{i + 1}</span>
                  <span className="ke-lt">{lineText(l) || "…"}</span>
                  <span className="ke-lm">
                    {unsure && <i className="ke-amber" title={tr("ed.lowConf")} />}
                    {fmtTime(l.start, 1)}
                  </span>
                </button>
              </div>
            );
          })}
        </aside>

        <main className="ke-main">
          <div className="ke-canvas" ref={wrapRef}>
            <canvas
              ref={canvasRef}
              onMouseDown={onMouseDown}
              onDoubleClick={(e) => {
                const L = layoutRef.current;
                if (!L) return;
                const { x, y } = pos(e);
                const hit = hitTest(H.present.song, H.present.track, viewRef.current, L, x, y, remPx());
                if (hit.kind === "note") startEdit(hit.ref);
              }}
              onMouseLeave={() => (hoverRef.current = null)}
            />
            {editing && editStyle && (
              <input
                className="ke-edit"
                style={editStyle}
                autoFocus
                value={editing.value}
                onChange={(e) => setEditing({ ...editing, value: e.target.value })}
                onBlur={() => commitEdit(false)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") commitEdit(false);
                  else if (e.key === "Tab") {
                    e.preventDefault();
                    commitEdit(true);
                  } else if (e.key === "Escape") setEditing(null);
                  e.stopPropagation();
                }}
              />
            )}
            {repeats.length > 0 && lastEdited !== null && !review && (
              <div className="ke-banner">
                <span>
                  {tr("ed.repeats", { n: lastEdited + 1, count: repeats.length, list: repeats.map((r) => r + 1).join(", ") })}
                </span>
                <button
                  className="ke-btn primary sm"
                  onClick={() => {
                    commit(applyToRepeats(H.present, lastEdited, repeats));
                    flash(tr("ed.timingCopied", { count: repeats.length }), "ok");
                    setLastEdited(null);
                  }}
                >
                  {tr("ed.applyRepeats")}
                </button>
                <button className="ke-btn ghost sm" onClick={() => setLastEdited(null)}>
                  {tr("ed.dismiss")}
                </button>
              </div>
            )}
            {review && (
              <div className="ke-review" data-testid="editor-review">
                <div className="ke-review-top">
                  <b>{tr("ed.reviewUncertain")}</b>
                  <span className="ke-review-count">
                    {tr("ed.reviewed", { done: reviewDone, total: review.total })}
                  </span>
                  <button className="ke-btn ghost sm" onClick={() => exitReview()}>
                    {tr("ed.exit")}
                  </button>
                </div>
                <div className="ke-review-bar">
                  <i style={{ width: `${(100 * reviewDone) / Math.max(1, review.total)}%` }} />
                </div>
                <div className="ke-review-keys">
                  <kbd>Enter</kbd> {tr("ed.rkAccept")} · <kbd>←</kbd>
                  <kbd>→</kbd> {tr("ed.rkNudge")} · <kbd>Shift</kbd>+<kbd>←</kbd>
                  <kbd>→</kbd> {tr("ed.rkLength")} · <kbd>↑</kbd>
                  <kbd>↓</kbd> {tr("ed.rkPitch")} · <kbd>M</kbd> {tr("ed.rkSnap")} · <kbd>Tab</kbd> {tr("ed.rkSkip")} · <kbd>Esc</kbd> {tr("ed.rkExit")}
                </div>
              </div>
            )}
            {tapMode && (
              <div className="ke-tapbadge">
                {tr("ed.tapBadge1")} <kbd>{tr("ed.keySpace")}</kbd> {tr("ed.tapBadge2")} · <kbd>Esc</kbd> {tr("ed.tapStop")}
              </div>
            )}
          </div>

          <div className="ke-lower">
            <section className="ke-insp">
              <div className="ke-panel-title">{tr("ed.selection")}</div>
              {one ? (
                <div className="ke-fields">
                  <Field label={tr("ed.syllable")}>
                    <button className="ke-syl" onClick={() => startEdit()} title={tr("ed.editText")}>
                      {one.text.replace(/ /g, "·") || "∅"}
                    </button>
                  </Field>
                  <Field label={tr("ed.start")} testId="editor-selection-start">
                    {one.start.toFixed(3)} s
                  </Field>
                  <Field label={tr("ed.length")}>{Math.round(one.duration * 1000)} ms</Field>
                  <Field label={tr("ed.pitch")}>{noteName(one.pitch)}</Field>
                  <Field label={tr("ed.type")}>
                    <span className={`ke-kind k-${one.kind}`}>{hasKey(`ed.kind.${one.kind}`) ? tr(`ed.kind.${one.kind}` as MsgKey) : one.kind}</span>
                  </Field>
                  <Field label={tr("ed.confidence")}>
                    {one.confidence === undefined ? (
                      <span className="ke-mute">—</span>
                    ) : (
                      <span className={isUncertain(one) ? "ke-amber-t" : "ke-ok-t"}>{Math.round(one.confidence * 100)}%</span>
                    )}
                  </Field>
                </div>
              ) : selNotes.length ? (
                <div className="ke-fields">
                  <Field label={tr("ed.selected")}>{tr("ed.notes", { count: selNotes.length })}</Field>
                  <Field label={tr("ed.span")}>
                    {fmtTime(Math.min(...selNotes.map((n) => n.start)), 2)} – {fmtTime(Math.max(...selNotes.map((n) => n.start + n.duration)), 2)}
                  </Field>
                </div>
              ) : (
                <div className="ke-hint">
                  {tr("ed.hint1")} <kbd>U</kbd> {tr("ed.hint2")} <kbd>?</kbd> {tr("ed.hint3")}
                </div>
              )}
              <div className="ke-actions">
                <button className="ke-btn sm" disabled={!sel.length} onClick={() => kind("golden")} title="G">
                  <i className="sw gold" /> {tr("ed.kind.golden")}
                </button>
                <button className="ke-btn sm" disabled={!sel.length} onClick={() => kind("freestyle")} title="F">
                  <i className="sw free" /> {tr("ed.kind.freestyle")}
                </button>
                <button className="ke-btn sm" disabled={!sel.length} onClick={() => kind("rap")} title="R">
                  <i className="sw rap" /> {tr("ed.kind.rap")}
                </button>
                <button className="ke-btn sm" disabled={!sel.length} onClick={() => commit(splitNote(H.present, sel[0], now()))} title="S">
                  {tr("ed.split")}
                </button>
                <button className="ke-btn sm" disabled={!sel.length} onClick={() => commit(joinNext(H.present, sel[0]))} title="J">
                  {tr("ed.join")}
                </button>
                <button className="ke-btn sm" disabled={!sel.length} onClick={() => commit(toggleBreakBefore(H.present, sel[0]))} title="B">
                  {tr("ed.lineBreak")}
                </button>
                <button className="ke-btn sm" disabled={!sel.length} onClick={playNote} title="P">
                  ▶ {tr("ed.note")}
                </button>
                <button className="ke-btn sm" onClick={snapMelody} title={tr("ed.snapPitchTitle")}>
                  ♪ {tr("ed.snapPitch")}
                </button>
                <button className="ke-btn sm" disabled={!sel.length} onClick={snapOnsets} title={tr("ed.snapStartsTitle")}>
                  ⌖ {tr("ed.snapStarts")}
                </button>
                <button className="ke-btn sm" onClick={copyToOther} title={tr("ed.copyTitle")}>
                  ⇄ {tr("ed.copyTo", { name: st.song.tracks.length > 1 ? st.song.tracks[otherTrack(st.song, st.track)!].name || "P2" : "P2" })}
                </button>
              </div>
            </section>
            <section className="ke-preview">
              <div className="ke-panel-title">
                {tr("ed.livePreview")} <span className="ke-mute">· {tr("ed.lineN", { n: focusLine + 1 })}</span>
              </div>
              <div className="ke-preview-box">
                <canvas ref={previewRef} />
              </div>
            </section>
          </div>
        </main>
      </div>

      <footer className="ke-transport">
        <button className="ke-play" onClick={togglePlay} title={tr("ed.playTitle")}>
          {playing ? "❚❚" : "▶"}
        </button>
        <div className="ke-time">
          <span ref={timeRef}>0:00.00</span>
          <small>/ {fmtTime(songEnd, 0)}</small>
        </div>
        <div className="ke-group labelled">
          <label>{tr("pause.speed")}</label>
          {SPEEDS.map((s) => (
            <button key={s} className={`ke-btn sm ${speed === s ? "on" : ""}`} onClick={() => setSpeed(s)}>
              {s}×
            </button>
          ))}
        </div>
        <div className="ke-group">
          <button className={`ke-btn sm toggle ${loop ? "on" : ""}`} onClick={toggleLoop} title={tr("ed.loopTitle")}>
            ⟲ {tr("ed.loopLine")}
          </button>
          <button className={`ke-btn sm toggle ${snap ? "on" : ""}`} onClick={() => setSnap((s) => !s)} title={tr("ed.onsetTitle")}>
            ⌖ {tr("ed.onsetSnap")}
          </button>
          <button className={`ke-btn sm toggle tap ${tapMode ? "on" : ""}`} onClick={toggleTap} title={tr("ed.tapTitle")}>
            ◉ {tr("ed.tap")}
          </button>
          <button
            className={`ke-btn sm toggle ${showSpectro ? "on" : ""}`}
            onClick={toggleSpectro}
            disabled={specState === "none"}
            title={tr("ed.spectroTitle")}
          >
            ▤ {tr("ed.spectro")}{showSpectro && specState === "computing" ? "…" : ""}
          </button>
        </div>
        <div className="ke-spacer" />
        <Slider label={tr("ed.guide")} value={guideVol} onChange={setGuideVol} color="var(--ke-p2)" />
        <Slider label={tr("ed.backing")} value={backingVol} onChange={setBackingVol} color="var(--ke-p1)" />
        <div className="ke-status">
          {busy ?? (audioState === "loading" ? tr("ed.loadingAudio") : audioState === "none" ? tr("ed.noAudio") : dirty ? tr("ed.unsaved") : tr("ed.allSaved"))}
        </div>
      </footer>

      {toast && <div className={`ke-toast ${toast.kind ?? ""}`}>{toast.msg}</div>}

      {help && (
        <EdModal wide labelId="ke-help-title" onClose={() => setHelp(false)}>
            <h2 id="ke-help-title">{tr("ed.shortcuts")}</h2>
            <div className="ke-keys">
              {shortcuts().map((g) => (
                <div key={g.group} className="ke-keygroup">
                  <h3>{g.group}</h3>
                  {g.keys.map(([k, d]) => (
                    <div key={k + d} className="ke-keyrow">
                      <span className="ke-kbds">
                        {k.split(" / ").map((x, i) => (
                          <kbd key={i}>{x}</kbd>
                        ))}
                      </span>
                      <span>{d}</span>
                    </div>
                  ))}
                </div>
              ))}
            </div>
            <div className="ke-modal-foot">
              <button className="ke-btn primary" autoFocus onClick={() => setHelp(false)}>
                {tr("ed.gotIt")}
              </button>
            </div>
        </EdModal>
      )}

      {shiftOpen && (
        <EdModal labelId="ke-shift-title" onClose={() => setShiftOpen(false)}>
            <h2 id="ke-shift-title">{tr("ed.shiftTitle")}</h2>
            <p className="ke-mute">{tr("ed.shiftBody")}</p>
            <div className="ke-shift">
              {[-100, -10].map((d) => (
                <button key={d} className="ke-btn" onClick={() => setShiftMs((m) => m + d)}>
                  {d}
                </button>
              ))}
              <input
                type="number"
                value={shiftMs}
                autoFocus
                onChange={(e) => setShiftMs(Number(e.target.value) || 0)}
                onKeyDown={(e) => {
                  e.stopPropagation();
                  if (e.key === "Enter") {
                    commit(shiftAll(H.present, shiftMs));
                    setShiftOpen(false);
                  } else if (e.key === "Escape") setShiftOpen(false);
                }}
              />
              <span className="ke-mute">ms</span>
              {[10, 100].map((d) => (
                <button key={d} className="ke-btn" onClick={() => setShiftMs((m) => m + d)}>
                  +{d}
                </button>
              ))}
            </div>
            <div className="ke-modal-foot">
              <button className="ke-btn ghost" onClick={() => setShiftOpen(false)}>
                {tr("common.cancel")}
              </button>
              <button
                className="ke-btn primary"
                disabled={!shiftMs}
                onClick={() => {
                  commit(shiftAll(H.present, shiftMs));
                  flash(tr("ed.shifted", { ms: `${shiftMs > 0 ? "+" : ""}${shiftMs}` }), "ok");
                  setShiftOpen(false);
                }}
              >
                {tr("ed.apply")}
              </button>
            </div>
        </EdModal>
      )}

      {confirmClose && (
        <EdModal labelId="ke-unsaved-title" backdropCloses={false} onClose={() => setConfirmClose(false)}>
            <h2 id="ke-unsaved-title">{tr("ed.unsavedTitle")}</h2>
            <p className="ke-mute">{tr("ed.unsavedBody")}</p>
            <div className="ke-modal-foot">
              <button className="ke-btn ghost" onClick={() => setConfirmClose(false)}>
                {tr("ed.keepEditing")}
              </button>
              <button
                className="ke-btn danger"
                onClick={() => {
                  setConfirmClose(false);
                  pause();
                  onClose(lastSaved.current);
                }}
              >
                {tr("ed.discard")}
              </button>
              <button
                className="ke-btn primary"
                autoFocus
                onClick={async () => {
                  const s = await doSave();
                  if (s) {
                    setConfirmClose(false);
                    pause();
                    onClose(s);
                  }
                }}
              >
                {tr("ed.saveClose")}
              </button>
            </div>
        </EdModal>
      )}
    </div>
  );
}

function Field({ label, children, testId }: { label: string; children: React.ReactNode; testId?: string }) {
  return (
    <div className="ke-field">
      <label>{label}</label>
      <div data-testid={testId}>{children}</div>
    </div>
  );
}

function Slider({ label, value, onChange, color }: { label: string; value: number; onChange(v: number): void; color: string }) {
  return (
    <label className="ke-slider" style={{ "--c": color } as CSSProperties}>
      <span>{label}</span>
      <input type="range" min={0} max={1} step={0.01} value={value} onChange={(e) => onChange(Number(e.target.value))} />
      <b>{Math.round(value * 100)}</b>
    </label>
  );
}

/**
 * Editor modal: a labelled dialog that takes focus, keeps Tab inside, closes on Esc (and on a backdrop click unless
 * `backdropCloses` is false) and gives focus back to whatever had it before.
 */
function EdModal({
  labelId,
  onClose,
  wide,
  backdropCloses = true,
  children,
}: {
  labelId: string;
  onClose: () => void;
  wide?: boolean;
  backdropCloses?: boolean;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    const el = ref.current;
    if (el && !el.contains(document.activeElement)) el.focus();
    return () => {
      if (prev && document.contains(prev)) prev.focus({ preventScroll: true });
    };
  }, []);
  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    } else if (e.key === "Tab") {
      const f = Array.from(ref.current?.querySelectorAll<HTMLElement>("button:not([disabled]), input, [tabindex]:not([tabindex='-1'])") ?? []);
      if (!f.length) return;
      const i = f.indexOf(document.activeElement as HTMLElement);
      const next = e.shiftKey ? (i <= 0 ? f.length - 1 : i - 1) : i === f.length - 1 ? 0 : i + 1;
      e.preventDefault();
      f[next].focus();
    }
  };
  return (
    <div className="ke-modal-bg" onClick={backdropCloses ? onClose : undefined}>
      <div
        ref={ref}
        className={`ke-modal${wide ? " wide" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={labelId}
        tabIndex={-1}
        data-nav-scope=""
        onClick={(e) => e.stopPropagation()}
        onKeyDown={onKeyDown}
      >
        {children}
      </div>
    </div>
  );
}
