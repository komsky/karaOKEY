import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useParty, type UnlockRecord } from "../state/party";
import { useAchievements, singerKey } from "../state/achievements";
import { ACHIEVEMENTS, ACH_COLOR, unlockedTonight, type AchId } from "./achievements";
import { useT, fmtList, type MsgKey } from "../i18n";
import "./modes.css";
import "./fun.css";

export const achName = (t: ReturnType<typeof useT>, id: AchId) => t(`party.ach.${id}.name` as MsgKey);
export const achDesc = (t: ReturnType<typeof useT>, id: AchId) => t(`party.ach.${id}.desc` as MsgKey);

/** Line art per achievement (no emoji), 24x24, drawn in currentColor. */
export function AchIcon({ id, size = "1.2em" }: { id: AchId; size?: string }) {
  let body: ReactNode;
  switch (id) {
    case "first":
      body = <path d="M7 21V4M7 4h11l-2.5 4L18 12H7" />;
      break;
    case "golden":
      body = (
        <>
          <path d="M9 18V6l10-2v12" />
          <circle cx="6.5" cy="18" r="2.5" fill="currentColor" />
          <circle cx="16.5" cy="16" r="2.5" fill="currentColor" />
        </>
      );
      break;
    case "perfect5":
      body = (
        <>
          <path d="M3 12h3l2-5 3 10 2-5h8" />
          <path d="M17 4l1 2 2 .3-1.5 1.4.4 2.1-1.9-1-1.9 1 .4-2.1L14 6.3 16 6z" fill="currentColor" strokeWidth="1" />
        </>
      );
      break;
    case "pitch":
      body = (
        <>
          <circle cx="12" cy="12" r="9" />
          <circle cx="12" cy="12" r="5" />
          <circle cx="12" cy="12" r="1.4" fill="currentColor" />
        </>
      );
      break;
    case "comeback":
      body = <path d="M4 19c2-6 5-9 9-9h3M13 6l4 4-4 4M4 19h4" />;
      break;
    case "duet":
      body = (
        <>
          <circle cx="8" cy="8" r="3" />
          <circle cx="16" cy="8" r="3" />
          <path d="M3 20c0-3.5 2.2-6 5-6s5 2.5 5 6M11 20c0-3.5 2.2-6 5-6s5 2.5 5 6" />
        </>
      );
      break;
    case "owl":
      body = <path d="M20 14.5A8.5 8.5 0 1 1 9.5 4a7 7 0 0 0 10.5 10.5z" />;
      break;
    case "polyglot":
      body = (
        <>
          <circle cx="12" cy="12" r="9" />
          <path d="M3 12h18M12 3c3 3.2 3 14.8 0 18M12 3c-3 3.2-3 14.8 0 18" />
        </>
      );
      break;
    case "marathon":
      body = (
        <>
          <circle cx="12" cy="13" r="8" />
          <path d="M12 9v4l3 2M10 2h4M12 2v3" />
        </>
      );
      break;
    case "champion":
      body = <path d="M4 7l4 4 4-7 4 7 4-4-2 11H6zM6 21h12" />;
      break;
  }
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      {body}
    </svg>
  );
}

/** Tonight's achievements per playerId (recomputed from the history). */
export function useTonight(): Map<string, AchId[]> {
  const history = useParty((s) => s.history);
  return useMemo(() => unlockedTonight(history), [history]);
}

/** Row of small badges for one singer: tonight's lit up, plus an all-time count when it is bigger. */
export function Badges({ playerId, name, tonight, max = 6 }: { playerId: string; name: string; tonight: Map<string, AchId[]>; max?: number }) {
  const t = useT();
  const mine = tonight.get(playerId) ?? [];
  const allTime = useAchievements((s) => Object.keys(s.byName[singerKey(name)] ?? {}).length);
  if (!mine.length && !allTime) return null;
  const sorted = ACHIEVEMENTS.filter((a) => mine.includes(a));
  const shown = sorted.slice(0, max);
  const label = t("party.ach.badges", { name, list: fmtList(sorted.map((a) => achName(t, a))) });
  return (
    <span className="achs" role="img" aria-label={label} title={label}>
      {shown.map((a) => (
        <span key={a} className="achs__b" style={{ ["--ac" as string]: ACH_COLOR[a] }} data-ach={a}>
          <AchIcon id={a} size="0.95em" />
        </span>
      ))}
      {sorted.length > max && <span className="achs__more">+{sorted.length - max}</span>}
      {allTime > sorted.length && <span className="achs__all">{t("party.ach.allTime", { count: allTime })}</span>}
    </span>
  );
}

const STEP_MS = 2300;
const FIRST_DELAY_MS = 900;

/**
 * Results-screen toasts: each achievement the song just unlocked pops up big and centred for ~2 s,
 * one after another. Never blocks input.
 */
export function AchievementToasts() {
  const last = useParty((s) => s.history[s.history.length - 1]);
  const list = useMemo<UnlockRecord[]>(() => (last && Date.now() - last.at < 120_000 ? (last.unlocks ?? []) : []), [last]);
  const [i, setI] = useState(-1);
  useEffect(() => {
    if (!list.length) return;
    const timers = [window.setTimeout(() => setI(0), FIRST_DELAY_MS)];
    for (let k = 1; k <= list.length; k++) timers.push(window.setTimeout(() => setI(k), FIRST_DELAY_MS + k * STEP_MS));
    return () => timers.forEach((x) => clearTimeout(x));
  }, [list]);
  const t = useT();
  const u = list[i];
  if (!u) return null;
  return (
    <div className="achtoast" role="status" aria-live="polite" key={i} style={{ ["--ac" as string]: ACH_COLOR[u.id], ["--pc" as string]: u.color }} data-testid="achievement-toast">
      <div className="achtoast__burst" aria-hidden="true" />
      <div className="achtoast__icon">
        <AchIcon id={u.id} size="100%" />
      </div>
      <div className="achtoast__text">
        <span className="achtoast__kicker">{t("party.ach.unlocked")}</span>
        <span className="achtoast__name">{achName(t, u.id)}</span>
        <span className="achtoast__player">{u.name}</span>
        <span className="achtoast__who">{achDesc(t, u.id)}</span>
        {u.firstEver && u.id !== "first" && <span className="achtoast__ever">{t("party.ach.firstEver")}</span>}
      </div>
      {list.length > 1 && (
        <span className="achtoast__dots" aria-hidden="true">
          {list.map((_, k) => (
            <i key={k} className={k === i ? "is-on" : ""} />
          ))}
        </span>
      )}
    </div>
  );
}
