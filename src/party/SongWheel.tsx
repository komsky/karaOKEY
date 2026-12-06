import { useEffect, useMemo, useRef, useState } from "react";
import type { SongEntry } from "../chart/types";
import { useParty, rotation, type PartyPlayer } from "../state/party";
import { useLibraryStore } from "../state/library";
import { Avatar, Button, Modal } from "../ui/components";
import { Cover } from "../ui/Cover";
import { IconMic, IconSparkle } from "../ui/Icons";
import { wheelCandidates, wheelRotation } from "./logic";
import "./modes.css";
import { useT } from "../i18n";

const SLICE_COLORS = ["#FF3D8B", "#3DE0FF", "#A98BFF", "#FFC53D", "#7CF0A9", "#FF8A3D"];
const MAX_SLICES = 10;
const SPIN_MS = 4600;

const reduced = () => typeof matchMedia !== "undefined" && matchMedia("(prefers-reduced-motion: reduce)").matches;

function shuffle<T>(a: T[]): T[] {
  const b = a.slice();
  for (let i = b.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [b[i], b[j]] = [b[j], b[i]];
  }
  return b;
}

type Phase = "idle" | "spinning" | "landed" | "singer" | "done";

/**
 * Song wheel: an animated roulette over (up to 10 of) the songs not sung tonight. After it lands it
 * optionally rolls the singer too (favouring whoever waited longest). "Sing it" puts the song at the
 * head of the queue and calls `onPicked`.
 */
export function SongWheel({ open, onClose, onPicked, onPick }: { open: boolean; onClose: () => void; onPicked: () => void; onPick?: (songId: string) => void }) {
  return open ? <WheelBody onClose={onClose} onPicked={onPicked} onPick={onPick} /> : null;
}

/** `onPick` (tournament): only the song is spun, and it is handed back instead of being queued. */
function WheelBody({ onClose, onPicked, onPick }: { onClose: () => void; onPicked: () => void; onPick?: (songId: string) => void }) {
  const songs = useLibraryStore((s) => s.songs);
  const history = useParty((s) => s.history);
  const queue = useParty((s) => s.queue);
  const players = useParty((s) => s.players);
  const opts = useParty((s) => s.opts);
  const enqueueFront = useParty((s) => s.enqueueFront);
  const t = useT();

  const pool = useMemo(() => {
    const ready = songs.filter((e) => e.status !== "importing" && e.status !== "failed");
    const used = [...history.map((h) => h.songId), ...queue.map((q) => q.songId)];
    return wheelCandidates(ready, used, opts.wheelFresh);
    // pool is fixed for one opening of the wheel
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [slots, setSlots] = useState<SongEntry[]>(() => shuffle(pool).slice(0, MAX_SLICES));
  const [rot, setRot] = useState(0);
  const [phase, setPhase] = useState<Phase>("idle");
  const [pick, setPick] = useState(-1);
  const [singer, setSinger] = useState<PartyPlayer | null>(null);
  const [tickName, setTickName] = useState<PartyPlayer | null>(null);
  const timers = useRef<number[]>([]);
  useEffect(() => () => timers.current.forEach((x) => clearTimeout(x)), []);
  const later = (fn: () => void, ms: number) => timers.current.push(window.setTimeout(fn, ms));

  const spin = () => {
    if (phase === "spinning" || phase === "singer" || !slots.length) return;
    let s = slots;
    if (phase !== "idle") {
      // re-spin: fresh selection of slices, without the song that just won
      const rest = pool.filter((e) => e.id !== slots[pick]?.id);
      s = shuffle(rest.length ? rest : pool).slice(0, MAX_SLICES);
      setSlots(s);
    }
    const i = Math.floor(Math.random() * s.length);
    setPick(i);
    setSinger(null);
    setTickName(null);
    setPhase("spinning");
    setRot((r) => wheelRotation(i, s.length, r, 5, Math.random() * 2 - 1));
    const ms = reduced() ? 50 : SPIN_MS;
    later(() => {
      setPhase("landed");
      if (opts.wheelSinger && players.length && !onPick) rollSinger();
      else setPhase("done");
    }, ms + 150);
  };

  const rollSinger = () => {
    // favour those who waited longest: random among the first half of the rotation
    const order = rotation(useParty.getState(), players.length).map((id) => players.find((p) => p.id === id)!).filter(Boolean);
    const pool2 = order.slice(0, Math.max(1, Math.ceil(order.length / 2)));
    const chosen = pool2[Math.floor(Math.random() * pool2.length)];
    if (reduced() || players.length < 2) {
      setSinger(chosen);
      setPhase("done");
      return;
    }
    setPhase("singer");
    // ticker that slows down and stops on the chosen singer
    const steps = 14 + players.length;
    const start = (players.indexOf(chosen) - steps + players.length * 20) % players.length;
    let at = 0;
    for (let k = 0; k <= steps; k++) {
      at += 60 + k * k * 1.6;
      const p = players[(start + k) % players.length];
      later(() => setTickName(p), at);
    }
    later(() => {
      setSinger(chosen);
      setPhase("done");
    }, at + 350);
  };

  const rootRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // keep keyboard focus alive as buttons swap: Spin -> (disabled) -> Sing it
    if (phase === "done") rootRef.current?.querySelector<HTMLElement>(".wheel__result [data-autofocus]")?.focus({ preventScroll: true });
  }, [phase]);

  const won = pick >= 0 ? slots[pick] : undefined;
  const go = () => {
    if (!won) return;
    if (onPick) onPick(won.id);
    else enqueueFront(won.id, "solo", singer ? [singer.id] : undefined);
    onClose();
    onPicked();
  };

  const n = Math.max(1, slots.length);
  const R = 100;
  const slice = 360 / n;
  return (
    <Modal open onClose={onClose} title={t("wheel.title")} wide className="wheelmodal">
      <div className="wheel" data-phase={phase} ref={rootRef}>
        <div className="wheel__stage">
          <div className="wheel__pointer" aria-hidden="true" />
          <svg className="wheel__svg" viewBox="-110 -110 220 220" style={{ transform: `rotate(${rot}deg)` }} aria-hidden="true">
            <circle r="106" className="wheel__rim" />
            {slots.map((e, i) => {
              const a0 = ((i * slice - 90) * Math.PI) / 180;
              const a1 = (((i + 1) * slice - 90) * Math.PI) / 180;
              const large = slice > 180 ? 1 : 0;
              const d = n === 1 ? `M 0 -${R} A ${R} ${R} 0 1 1 -0.01 -${R} Z` : `M0 0 L ${R * Math.cos(a0)} ${R * Math.sin(a0)} A ${R} ${R} 0 ${large} 1 ${R * Math.cos(a1)} ${R * Math.sin(a1)} Z`;
              const mid = i * slice + slice / 2;
              const c = SLICE_COLORS[i % SLICE_COLORS.length];
              const title = e.song.header.title;
              return (
                <g key={e.id + i} className={i === pick && phase !== "spinning" ? "wheel__slice is-win" : "wheel__slice"}>
                  <path d={d} fill={c} fillOpacity={i % 2 ? 0.26 : 0.4} stroke="#0E0B1F" strokeWidth="1.2" />
                  <text transform={`rotate(${mid - 90}) translate(${R - 8} 0)`} textAnchor="end" dominantBaseline="middle" className="wheel__label">
                    {title.length > 18 ? title.slice(0, 17) + "…" : title}
                  </text>
                </g>
              );
            })}
            {Array.from({ length: n }, (_, i) => {
              const a = ((i * slice - 90) * Math.PI) / 180;
              return <circle key={i} cx={103 * Math.cos(a)} cy={103 * Math.sin(a)} r="2.2" className="wheel__peg" />;
            })}
          </svg>
          <div className="wheel__hub" aria-hidden="true">
            <IconSparkle size="2.4rem" />
          </div>
        </div>
        <div className="wheel__side">
          {!won || phase === "spinning" ? (
            <>
              <p className="eyebrow eyebrow--gold">{phase === "spinning" ? t("wheel.roundAndRound") : t("wheel.lucky")}</p>
              <h3 className="wheel__h">{phase === "spinning" ? t("wheel.whereStop") : t("wheel.onWheel", { songs: t("common.songs", { count: pool.length }) })}</h3>
              <p className="muted">{opts.wheelFresh ? t("wheel.fresh") : t("wheel.any")}</p>
              <Button variant="gold" size="xl" icon={<IconSparkle />} onClick={spin} disabled={phase === "spinning" || !slots.length} autoFocusNav>
                {phase === "spinning" ? t("wheel.spinning") : t("wheel.spin")}
              </Button>
            </>
          ) : (
            <div className="wheel__result" aria-live="polite">
              <p className="eyebrow eyebrow--gold">{t("wheel.spoken")}</p>
              <div className="wheel__song">
                <span className="wheel__art">
                  <Cover entry={won} />
                </span>
                <span>
                  <span className="wheel__title">{won.song.header.title}</span>
                  <span className="muted">{won.song.header.artist}</span>
                </span>
              </div>
              {(phase === "singer" || singer) && (
                <div className="wheel__singer" data-final={singer ? "" : undefined}>
                  <span className="muted">{t("wheel.sungBy")}</span>
                  {(singer ?? tickName) && (
                    <span className="wheel__who" data-singer={(singer ?? tickName)!.name} key={(singer ?? tickName)!.id + (singer ? "!" : "")} style={{ ["--c" as string]: (singer ?? tickName)!.color }}>
                      <Avatar name={(singer ?? tickName)!.name} color={(singer ?? tickName)!.color} />
                      {(singer ?? tickName)!.name}
                    </span>
                  )}
                </div>
              )}
              <div className="row">
                <Button variant="primary" size="xl" icon={<IconMic />} onClick={go} disabled={phase !== "done"} autoFocusNav>
                  {t("wheel.singIt")}
                </Button>
                <Button size="lg" onClick={spin} disabled={phase !== "done"}>
                  {t("wheel.again")}
                </Button>
              </div>
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
}
