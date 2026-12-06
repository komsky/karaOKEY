import { useEffect, useRef, useState } from "react";
import type { SongEntry } from "../chart/types";
import type { PlayerSetup } from "./types";
import { StageEngine } from "./engine";
import type { Performance } from "./replay";
import "./stage.css";
import { useT } from "../i18n";

export interface ReplayViewProps {
  entry: SongEntry;
  players: PlayerSetup[];
  perf: Performance;
  from: number;
  to: number;
  /** "Best moment" / "Full performance" */
  label: string;
  onClose(): void;
}

/**
 * Full-screen instant replay over the results screen: the stage re-rendered from the recorded pitch
 * frames, with the backing track and each singer's recorded voice on the same clock.
 * Keys: Esc / Backspace close, Enter / R watch again (after it ends), Space pause/resume.
 */
export function ReplayView({ entry, players, perf, from, to, label, onClose }: ReplayViewProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const engRef = useRef<StageEngine | null>(null);
  const [ended, setEnded] = useState(false);
  const close = useRef(onClose);
  close.current = onClose;

  useEffect(() => {
    const eng = new StageEngine(
      rootRef.current!,
      entry,
      players,
      false,
      { onPhase: () => {}, onFinish: () => {}, onToast: () => {} },
      { replay: { perf, from, to, onEnd: () => setEnded(true) } },
    );
    engRef.current = eng;
    void eng.start();
    return () => {
      eng.dispose();
      engRef.current = null;
      delete (window as { __kstReplay?: unknown }).__kstReplay;
    };
  }, [entry, players, perf, from, to]);

  const again = () => {
    setEnded(false);
    engRef.current?.replayAgain();
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const k = e.key;
      if (k === "Escape" || k === "Backspace") {
        if (!e.repeat) close.current();
      } else if ((k === "Enter" || k === "r" || k === "R") && ended) {
        if (!e.repeat) again();
      } else if (k === "Enter" && !ended) {
        /* swallow: Enter must not reach the results screen while the replay runs */
      } else return;
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ended]);

  const t = useT();
  const mmss = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
  return (
    <div className="kst-wrap kst-cursor krp-wrap" role="dialog" aria-label={t("replay.aria", { label })} data-testid="replay">
      <div ref={rootRef} className="kst-root" />
      <div className="krp-badge" aria-hidden="true">
        <i className="krp-dot" /> {t("replay.badge")} · {label} · {mmss(from)}–{mmss(to)}
      </div>
      <button className="krp-close" onClick={() => close.current()}>
        {t("common.close")} <span className="krs-key">Esc</span>
      </button>
      {ended && (
        <div className="krp-end">
          <button className="krp-btn krp-primary" autoFocus onClick={again}>
            {t("replay.again")} <span className="krs-key">Enter</span>
          </button>
          <button className="krp-btn" onClick={() => close.current()}>
            {t("replay.back")} <span className="krs-key">Esc</span>
          </button>
        </div>
      )}
    </div>
  );
}
