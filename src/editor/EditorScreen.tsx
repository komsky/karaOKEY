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
  noteName,
  pitchRange,
  tx,
  xt,
  type Layout,
  type View,
} from "./render";
import { computeOnsets, computePeaks, snapTo, type Peaks } from "./waveform";
import { createPlayer, decodeMono, getPlatform } from "./deps";
import { SHORTCUTS } from "./shortcuts";
import "./editor.css";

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
  | { type: "box"; x0: number; y0: number; x1: number; y1: number; add: boolean; baseSel: NoteRef[] };

interface TapSession {
  base: EditState;
  from: NoteRef;
  taps: Tap[];
  down: number | null;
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

  /* ---------------------------------------------------------------- refs */
  const platformRef = useRef<Platform | null>(null);
  const playerRef = useRef<Player | null>(null);
  const peaksRef = useRef<Peaks | null>(null);
  const onsetsRef = useRef<number[]>([]);
  const viewRef = useRef<View>({ t0: 0, pps: 120 });
  const layoutRef = useRef<Layout | null>(null);
  const rangeRef = useRef<[number, number]>(pitchRange(st.song, st.track));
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
    const [lo, hi] = pitchRange(st.song, st.track);
    const r = rangeRef.current;
    if (lo < r[0] || hi > r[1]) rangeRef.current = [Math.min(lo, r[0]), Math.max(hi, r[1])];
  }

  /* live mirror of state for the rAF loop and global key handlers */
  const live = useRef({ snap, loop, tapMode, speed, focusLine, f0, songEnd });
  live.current = { snap, loop, tapMode, speed, focusLine, f0, songEnd };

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
          const p = computePeaks(samples, sampleRate, 0.01);
          peaksRef.current = p;
          onsetsRef.current = computeOnsets(p.rms, p.hop);
        } catch (e) {
          console.warn("[editor] waveform decode failed", e);
        }
      }
    })();
    return () => {
      dead = true;
      player?.dispose();
      playerRef.current = null;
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
      // loop line
      if (lv.loop && playingNow && loopLineRef.current !== null) {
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
      drawEditor(ctx, {
        song: state.song,
        track: state.track,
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
        loop: ll ? { start: ll.start - 0.6, end: ll.end + 0.35 } : null,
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

  const onMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0 || !layoutRef.current) return;
    const { x, y } = pos(e);
    const L = layoutRef.current;
    const v = viewRef.current;
    const S = H.present;
    const hit = hitTest(S.song, S.track, v, L, x, y);
    if (hit.kind === "ruler") {
      dragRef.current = { type: "ruler", x0: x, t0: v.t0, moved: false };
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
        const hit = hitTest(H.present.song, H.present.track, v, L, x, y);
        hoverRef.current = hit.kind === "note" ? refKey(hit.ref) : null;
        c.style.cursor =
          hit.kind === "note" ? (hit.part === "body" ? (hit.zone === "roll" ? "grab" : "ew-resize") : "col-resize") : hit.kind === "ruler" ? "pointer" : "crosshair";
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
      setBusy("Saving…");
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
      flash("Saved", "ok");
      return saved;
    } catch (e) {
      console.error(e);
      flash(`Save failed: ${e instanceof Error ? e.message : String(e)}`, "err");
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
      setBusy(`Re-pitching ${lines.length || "all"} line(s)…`);
      const res = await pf.repitch(saved, lines.length ? lines : undefined);
      const song = withWordConfidence(res.song, res.analysis?.words);
      H.push({ ...H.present, song, sel: [] });
      savedSong.current = song;
      lastSaved.current = res;
      bump();
      flash("Pitches updated from the vocal", "ok");
    } catch (e) {
      flash(`Re-pitch failed: ${e instanceof Error ? e.message : String(e)}`, "err");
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
      if (!on) flash("Tap-along: Space down = syllable start, Space up = end");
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
    if (tgt && tgt.tagName === "BUTTON") tgt.blur(); // keys belong to the editor, not the last clicked button
    const k = e.key;
    const ctrl = e.ctrlKey || e.metaKey;
    const S = H.present;
    if (help) {
      if (k === "Escape" || k === "?") {
        setHelp(false);
        e.preventDefault();
      }
      return;
    }
    let handled = true;
    const lowered = k.length === 1 ? k.toLowerCase() : k;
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
    } else if (ctrl || e.altKey) handled = false;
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
      } else flash("No uncertain notes left", "ok");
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
      else select([]);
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
          <span className="ke-crumb">Timing editor</span>
        </div>
        <div className="ke-title">
          <div className="ke-song">{st.song.header.title || "Untitled"}</div>
          <div className="ke-artist">{st.song.header.artist}</div>
        </div>
        {st.song.tracks.length > 1 && (
          <div className="ke-seg" role="tablist">
            {st.song.tracks.map((t, i) => (
              <button
                key={i}
                className={i === st.track ? "on" : ""}
                onClick={() => {
                  H.replace({ ...H.present, track: i, sel: [] });
                  rangeRef.current = pitchRange(H.present.song, i);
                  setLastEdited(null);
                  bump();
                }}
              >
                {t.name || `P${i + 1}`}
              </button>
            ))}
          </div>
        )}
        <button
          className={`ke-chip ${uncertainCount ? "amber" : "ok"}`}
          onClick={() => keyDown.current(new KeyboardEvent("keydown", { key: "u" }))}
          title="Jump to next uncertain note (U)"
        >
          <i className="dot" />
          {uncertainCount ? `${uncertainCount} uncertain` : "All notes trusted"}
        </button>
        <div className="ke-spacer" />
        <div className="ke-group">
          <button className="ke-btn icon" onClick={undo} disabled={!H.canUndo} title="Undo (Ctrl+Z)">
            ↶
          </button>
          <button className="ke-btn icon" onClick={redo} disabled={!H.canRedo} title="Redo (Ctrl+Shift+Z)">
            ↷
          </button>
        </div>
        <button className="ke-btn" onClick={() => setShiftOpen(true)} title="Shift every note by an offset">
          Shift all…
        </button>
        {pfKind === "tauri" && (
          <button className="ke-btn" onClick={() => void doRepitch()} title="Re-detect pitches of the lines you changed">
            Re-pitch lines
          </button>
        )}
        <button className="ke-btn icon" onClick={() => setHelp(true)} title="Keyboard shortcuts (?)">
          ?
        </button>
        <button className="ke-btn primary" onClick={() => void doSave()} disabled={!dirty || !!busy} title="Save (Ctrl+S)">
          {dirty ? "Save" : "Saved"}
        </button>
        <button className="ke-btn" onClick={requestClose} title="Close editor">
          Close
        </button>
      </header>

      <div className="ke-body">
        <aside className="ke-side" ref={sideRef}>
          <div className="ke-side-head">
            <span>Lines</span>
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
                    {unsure && <i className="ke-amber" title="Has low-confidence notes" />}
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
                const hit = hitTest(H.present.song, H.present.track, viewRef.current, L, x, y);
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
            {repeats.length > 0 && lastEdited !== null && (
              <div className="ke-banner">
                <span>
                  Line {lastEdited + 1} repeats {repeats.length}× ({repeats.map((r) => r + 1).join(", ")})
                </span>
                <button
                  className="ke-btn primary sm"
                  onClick={() => {
                    commit(applyToRepeats(H.present, lastEdited, repeats));
                    flash(`Timing copied to ${repeats.length} repeated line(s)`, "ok");
                    setLastEdited(null);
                  }}
                >
                  Apply timing to repeats
                </button>
                <button className="ke-btn ghost sm" onClick={() => setLastEdited(null)}>
                  Dismiss
                </button>
              </div>
            )}
            {tapMode && (
              <div className="ke-tapbadge">
                TAP-ALONG · hold <kbd>Space</kbd> for each syllable · <kbd>Esc</kbd> stop
              </div>
            )}
          </div>

          <div className="ke-lower">
            <section className="ke-insp">
              <div className="ke-panel-title">Selection</div>
              {one ? (
                <div className="ke-fields">
                  <Field label="Syllable">
                    <button className="ke-syl" onClick={() => startEdit()} title="Edit text (Enter)">
                      {one.text.replace(/ /g, "·") || "∅"}
                    </button>
                  </Field>
                  <Field label="Start" testId="editor-selection-start">
                    {one.start.toFixed(3)} s
                  </Field>
                  <Field label="Length">{Math.round(one.duration * 1000)} ms</Field>
                  <Field label="Pitch">{noteName(one.pitch)}</Field>
                  <Field label="Type">
                    <span className={`ke-kind k-${one.kind}`}>{one.kind}</span>
                  </Field>
                  <Field label="Confidence">
                    {one.confidence === undefined ? (
                      <span className="ke-mute">—</span>
                    ) : (
                      <span className={isUncertain(one) ? "ke-amber-t" : "ke-ok-t"}>{Math.round(one.confidence * 100)}%</span>
                    )}
                  </Field>
                </div>
              ) : selNotes.length ? (
                <div className="ke-fields">
                  <Field label="Selected">{selNotes.length} notes</Field>
                  <Field label="Span">
                    {fmtTime(Math.min(...selNotes.map((n) => n.start)), 2)} – {fmtTime(Math.max(...selNotes.map((n) => n.start + n.duration)), 2)}
                  </Field>
                </div>
              ) : (
                <div className="ke-hint">
                  Click a note, drag a box, or press <kbd>U</kbd> for the next uncertain note. <kbd>?</kbd> shows all keys.
                </div>
              )}
              <div className="ke-actions">
                <button className="ke-btn sm" disabled={!sel.length} onClick={() => kind("golden")} title="G">
                  <i className="sw gold" /> Golden
                </button>
                <button className="ke-btn sm" disabled={!sel.length} onClick={() => kind("freestyle")} title="F">
                  <i className="sw free" /> Freestyle
                </button>
                <button className="ke-btn sm" disabled={!sel.length} onClick={() => kind("rap")} title="R">
                  <i className="sw rap" /> Rap
                </button>
                <button className="ke-btn sm" disabled={!sel.length} onClick={() => commit(splitNote(H.present, sel[0], now()))} title="S">
                  Split
                </button>
                <button className="ke-btn sm" disabled={!sel.length} onClick={() => commit(joinNext(H.present, sel[0]))} title="J">
                  Join
                </button>
                <button className="ke-btn sm" disabled={!sel.length} onClick={() => commit(toggleBreakBefore(H.present, sel[0]))} title="B">
                  Line break
                </button>
                <button className="ke-btn sm" disabled={!sel.length} onClick={playNote} title="P">
                  ▶ Note
                </button>
              </div>
            </section>
            <section className="ke-preview">
              <div className="ke-panel-title">
                Live preview <span className="ke-mute">· line {focusLine + 1}</span>
              </div>
              <div className="ke-preview-box">
                <canvas ref={previewRef} />
              </div>
            </section>
          </div>
        </main>
      </div>

      <footer className="ke-transport">
        <button className="ke-play" onClick={togglePlay} title="Play / pause (Space)">
          {playing ? "❚❚" : "▶"}
        </button>
        <div className="ke-time">
          <span ref={timeRef}>0:00.00</span>
          <small>/ {fmtTime(songEnd, 0)}</small>
        </div>
        <div className="ke-group labelled">
          <label>Speed</label>
          {SPEEDS.map((s) => (
            <button key={s} className={`ke-btn sm ${speed === s ? "on" : ""}`} onClick={() => setSpeed(s)}>
              {s}×
            </button>
          ))}
        </div>
        <div className="ke-group">
          <button className={`ke-btn sm toggle ${loop ? "on" : ""}`} onClick={toggleLoop} title="Loop current line (L)">
            ⟲ Loop line
          </button>
          <button className={`ke-btn sm toggle ${snap ? "on" : ""}`} onClick={() => setSnap((s) => !s)} title="Snap to vocal onsets (O, hold Alt while dragging to bypass)">
            ⌖ Onset snap
          </button>
          <button className={`ke-btn sm toggle tap ${tapMode ? "on" : ""}`} onClick={toggleTap} title="Tap-along mode (T)">
            ◉ Tap-along
          </button>
        </div>
        <div className="ke-spacer" />
        <Slider label="Guide vocal" value={guideVol} onChange={setGuideVol} color="var(--ke-p2)" />
        <Slider label="Backing" value={backingVol} onChange={setBackingVol} color="var(--ke-p1)" />
        <div className="ke-status">
          {busy ?? (audioState === "loading" ? "Loading audio…" : audioState === "none" ? "No audio" : dirty ? "Unsaved changes" : "All changes saved")}
        </div>
      </footer>

      {toast && <div className={`ke-toast ${toast.kind ?? ""}`}>{toast.msg}</div>}

      {help && (
        <div className="ke-modal-bg" onClick={() => setHelp(false)}>
          <div className="ke-modal wide" onClick={(e) => e.stopPropagation()}>
            <h2>Keyboard shortcuts</h2>
            <div className="ke-keys">
              {SHORTCUTS.map((g) => (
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
              <button className="ke-btn primary" onClick={() => setHelp(false)}>
                Got it
              </button>
            </div>
          </div>
        </div>
      )}

      {shiftOpen && (
        <div className="ke-modal-bg" onClick={() => setShiftOpen(false)}>
          <div className="ke-modal" onClick={(e) => e.stopPropagation()}>
            <h2>Shift whole song</h2>
            <p className="ke-mute">Moves every note of every track. Positive = later.</p>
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
                Cancel
              </button>
              <button
                className="ke-btn primary"
                disabled={!shiftMs}
                onClick={() => {
                  commit(shiftAll(H.present, shiftMs));
                  flash(`Shifted ${shiftMs > 0 ? "+" : ""}${shiftMs} ms`, "ok");
                  setShiftOpen(false);
                }}
              >
                Apply
              </button>
            </div>
          </div>
        </div>
      )}

      {confirmClose && (
        <div className="ke-modal-bg">
          <div className="ke-modal">
            <h2>Unsaved changes</h2>
            <p className="ke-mute">Save your timing fixes before leaving the editor?</p>
            <div className="ke-modal-foot">
              <button className="ke-btn ghost" onClick={() => setConfirmClose(false)}>
                Keep editing
              </button>
              <button
                className="ke-btn danger"
                onClick={() => {
                  setConfirmClose(false);
                  pause();
                  onClose(lastSaved.current);
                }}
              >
                Discard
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
                Save &amp; close
              </button>
            </div>
          </div>
        </div>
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
