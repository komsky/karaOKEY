import { useEffect, useRef, useState } from "react";
import type { SingScreenProps } from "./types";
import { StageEngine, isDemoUrl, type Phase, type PracticeState } from "./engine";
import "./stage.css";
import { t, useT, type MsgKey } from "../i18n";

type Item = "Resume" | "Practice this line" | "Loop" | "Speed" | "Restart" | "Quit";

function menuFor(ps: PracticeState): Item[] {
  return ps.practice ? ["Resume", "Loop", "Speed", "Restart", "Quit"] : ["Resume", "Practice this line", "Restart", "Quit"];
}
const ITEM_KEY: Record<Item, MsgKey> = {
  Resume: "pause.resume",
  "Practice this line": "pause.practiceLine",
  Loop: "pause.loop",
  Speed: "pause.speed",
  Restart: "pause.restart",
  Quit: "pause.quit",
};
function itemLabel(it: Item, ps: PracticeState): string {
  if (it === "Loop") return ps.loop ? t("pause.loopOn") : t("pause.loopOff");
  if (it === "Speed") return t("pause.speedPct", { pct: Math.round(ps.rate * 100) }) + (ps.preparing !== undefined ? t("pause.preparing", { pct: Math.round(ps.preparing * 100) }) : "");
  return t(ITEM_KEY[it]);
}

/**
 * The sing screen. React mounts a root div; StageEngine draws everything on its own rAF loop.
 * Keyboard: Esc / P / Space pause (menu: arrows + Enter), Up/Down (or Left/Right) guide vocal volume,
 * M mute guide, Enter skips the instrumental tail after the last line.
 * Practice mode (`practice` prop, or pause menu "Practice this line"): L loop line, S speed 100/75/50%.
 */
export function SingScreen({ entry, players, onFinish, onQuit, demo, practice, hideNotes, onProgress, finishNow, theme }: SingScreenProps) {
  useT(); // re-render labels on language change
  const rootRef = useRef<HTMLDivElement>(null);
  const engRef = useRef<StageEngine | null>(null);
  const cbs = useRef({ onFinish, onQuit, onProgress });
  cbs.current = { onFinish, onQuit, onProgress };
  const [phase, setPhase] = useState<Phase>("loading");
  const [toast, setToast] = useState<{ msg: string; id: number } | null>(null);
  const [sel, setSel] = useState(0);
  const selRef = useRef(0);
  selRef.current = sel;
  const [cursor, setCursor] = useState(false);
  const [ps, setPs] = useState<PracticeState>({ practice: !!practice, loop: false, rate: 1 });
  const menu = menuFor(ps);
  const menuRef = useRef(menu);
  menuRef.current = menu;
  const playersKey = JSON.stringify(players);

  useEffect(() => {
    const root = rootRef.current!;
    const eng = new StageEngine(root, entry, players, demo ?? isDemoUrl(), {
      onPhase: (p) => setPhase(p),
      onFinish: (r) => cbs.current.onFinish(r),
      onToast: (msg) => setToast({ msg, id: Math.random() }),
      onPractice: (s) => setPs(s),
      onProgress: (p) => cbs.current.onProgress?.(p),
    }, { practice: !!practice, theme: theme ?? "auto" });
    setPs(eng.practiceState);
    engRef.current = eng;
    void eng.start();
    return () => {
      eng.dispose();
      engRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entry, playersKey, demo, practice, theme]);

  // party props: live-updatable without restarting the song
  const hideKey = JSON.stringify(hideNotes ?? false);
  useEffect(() => {
    if (engRef.current) engRef.current.hideNotes = hideNotes ?? false;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hideKey, entry, playersKey, demo, practice]);
  useEffect(() => {
    if (finishNow) engRef.current?.finishEarly();
  }, [finishNow]);

  useEffect(() => {
    if (!toast) return;
    const tm = setTimeout(() => setToast(null), 2400);
    return () => clearTimeout(tm);
  }, [toast]);

  useEffect(() => {
    if (phase === "paused") setSel(0);
  }, [phase]);

  const choose = (i: number) => {
    const eng = engRef.current;
    if (!eng) return;
    const item = menuRef.current[i];
    if (item === "Resume") eng.resume();
    else if (item === "Practice this line") {
      eng.enterPractice(true);
      eng.resume();
    } else if (item === "Loop") eng.toggleLoop();
    else if (item === "Speed") eng.cycleSpeed();
    else if (item === "Restart") eng.restart();
    else cbs.current.onQuit();
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const eng = engRef.current;
      if (!eng) return;
      const k = e.key;
      const paused = eng.phase === "paused";
      let handled = true;
      if (paused) {
        const N = menuRef.current.length;
        if (k === "ArrowUp") setSel((s) => (s + N - 1) % N);
        else if (k === "ArrowDown" || k === "Tab") setSel((s) => (s + 1) % N);
        else if (k === "Enter") {
          if (!e.repeat) choose(selRef.current);
        } else if (k === "Escape" || k === "p" || k === "P" || k === " ") {
          if (!e.repeat) eng.resume();
        } else handled = false;
      } else {
        if (k === "Escape" || k === "p" || k === "P" || k === " ") {
          if (!e.repeat) eng.pause();
        } else if (k === "ArrowUp" || k === "ArrowRight") eng.adjustGuide(0.1);
        else if (k === "ArrowDown" || k === "ArrowLeft") eng.adjustGuide(-0.1);
        else if (k === "m" || k === "M") {
          if (!e.repeat) eng.toggleGuideMute();
        } else if (k === "l" || k === "L") {
          if (!e.repeat) eng.toggleLoop();
        } else if (k === "s" || k === "S") {
          if (!e.repeat) eng.cycleSpeed();
        } else if (k === "Enter") eng.trySkipOutro();
        else handled = false;
      }
      if (handled) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // show the mouse cursor briefly after movement
  useEffect(() => {
    if (!cursor) return;
    const tm = setTimeout(() => setCursor(false), 2500);
    return () => clearTimeout(tm);
  }, [cursor]);

  return (
    <div className={"kst-wrap" + (cursor || phase === "paused" ? " kst-cursor" : "")} onMouseMove={() => !cursor && setCursor(true)}>
      <div ref={rootRef} className="kst-root" />
      {phase === "loading" && <div className="kst-loading">{t("stage.loading")}</div>}
      {phase !== "paused" && phase !== "outro" && phase !== "done" && (
        <button className="kst-pausebtn" aria-label={t("pause.pause")} onClick={() => engRef.current?.pause()}>
          II
        </button>
      )}
      {phase === "paused" && (
        <div className="kst-overlay">
          <div className="kst-menu" role="menu">
            <h2>{ps.practice ? t("sheet.practice") : t("pause.paused")}</h2>
            {menu.map((m, i) => (
              <button key={m} role="menuitem" className={i === sel ? "kst-sel" : ""} onMouseEnter={() => setSel(i)} onClick={() => choose(i)}>
                {itemLabel(m, ps)}
              </button>
            ))}
            <div className="kst-menu-hint">
              {t("pause.hint1")}
              <br />
              {t("pause.hint2")}
              {ps.practice && (
                <>
                  <br />
                  {t("pause.hint3")}
                </>
              )}
            </div>
          </div>
        </div>
      )}
      {toast && (
        <div key={toast.id} className="kst-toast">
          {toast.msg}
        </div>
      )}
    </div>
  );
}
