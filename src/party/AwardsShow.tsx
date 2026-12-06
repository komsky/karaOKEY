import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useParty, leaderboard } from "../state/party";
import { Avatar, Button, cx } from "../ui/components";
import { IconStar, IconTrophy } from "../ui/Icons";
import { AWARD_COLOR, computeAwards, type Award, type AwardId } from "./awards";
import { Badges, useTonight } from "./AchievementsUI";
import { useT, fmtList, fmtNumber, type MsgKey } from "../i18n";
import "./modes.css";
import "./fun.css";

/** Line art per award (no emoji), 24x24 in currentColor. */
function AwardIcon({ id }: { id: AwardId }) {
  let body: ReactNode;
  switch (id) {
    case "brave":
      body = <path d="M12 3c1 4 5 5 5 10a5 5 0 0 1-10 0c0-2 1-3 2-4 0 2 1 3 2 3 0-3-1-5 1-9z" />;
      break;
    case "improved":
      body = <path d="M3 17l6-6 4 4 8-8M15 7h6v6" />;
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
    case "duet":
      body = (
        <>
          <circle cx="8" cy="8" r="3" />
          <circle cx="16" cy="8" r="3" />
          <path d="M3 20c0-3.5 2.2-6 5-6s5 2.5 5 6M11 20c0-3.5 2.2-6 5-6s5 2.5 5 6" />
        </>
      );
      break;
    case "crowd":
      body = <path d="M12 21s-8-5-8-11a4.5 4.5 0 0 1 8-2.8A4.5 4.5 0 0 1 20 10c0 6-8 11-8 11z" />;
      break;
    case "mvp":
      body = <path d="M4 7l4 4 4-7 4 7 4-4-2 11H6zM6 21h12" />;
      break;
  }
  return (
    <svg width="100%" height="100%" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      {body}
    </svg>
  );
}

function detail(t: ReturnType<typeof useT>, a: Award): string {
  const n = a.id === "golden" || a.id === "brave" ? String(a.value) : fmtNumber(a.value);
  return t(`party.award.${a.id}.detail` as MsgKey, { n, song: a.song ?? "" });
}

/**
 * End-of-night awards show: one animated award card at a time (Enter / Space / Right / gamepad A
 * for the next one, Left to go back, Esc to leave), then tonight's podium.
 */
export function AwardsShow({ onClose }: { onClose: () => void }) {
  const history = useParty((s) => s.history);
  const awards = useMemo(() => computeAwards(history), [history]);
  const rows = useMemo(() => leaderboard(history), [history]);
  const tonight = useTonight();
  const t = useT();
  const [step, setStep] = useState(0);
  const total = awards.length + 1; // + podium
  const last = step >= awards.length;
  const root = useRef<HTMLDivElement>(null);

  const next = () => (last ? onClose() : setStep((s) => Math.min(total - 1, s + 1)));
  const prev = () => setStep((s) => Math.max(0, s - 1));
  const keys = useRef({ next, prev, onClose });
  keys.current = { next, prev, onClose };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const k = e.key;
      const go = k === "Enter" || k === " " || k === "ArrowRight" || k === "ArrowDown" || k === "PageDown";
      const back = k === "ArrowLeft" || k === "ArrowUp" || k === "PageUp";
      const quit = k === "Escape" || k === "Backspace" || k === "BrowserBack";
      if (!go && !back && !quit) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.repeat && go) return;
      if (go) keys.current.next();
      else if (back) keys.current.prev();
      else keys.current.onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  // keep focus inside the show (gamepad presses are sent to the focused element)
  useEffect(() => {
    root.current?.querySelector<HTMLElement>("[data-autofocus]")?.focus({ preventScroll: true });
  }, [step]);

  const a = awards[step];
  return createPortal(
    <div className="awards" role="dialog" aria-modal="true" aria-label={t("party.awards.title")} ref={root} data-nav-scope="" data-testid="awards-show">
      <div className="awards__spot" aria-hidden="true" />
      <header className="awards__top">
        <span className="awards__brand">
          <IconTrophy /> {t("party.awards.title")}
        </span>
        <span className="awards__count">{t("party.awards.count", { n: step + 1, total })}</span>
      </header>

      {a ? (
        <section key={a.id} className="award" style={{ ["--ac" as string]: AWARD_COLOR[a.id], ["--wc" as string]: a.winners[0]?.color }} data-award={a.id} aria-live="polite">
          <div className="award__rays" aria-hidden="true" />
          <div className="award__card">
            <span className="award__kicker">{t("party.awards.kicker")}</span>
            <h2 className="award__name">{t(`party.award.${a.id}.name` as MsgKey)}</h2>
            <div className="award__icon">
              <AwardIcon id={a.id} />
            </div>
            <span className="award__goes">{t("party.awards.goesTo")}</span>
            <div className="award__winners">
              {a.winners.map((w) => (
                <span key={w.playerId} className="award__winner" style={{ ["--c" as string]: w.color }}>
                  <Avatar name={w.name} color={w.color} size="lg" />
                  <span className="award__wname">{w.name}</span>
                </span>
              ))}
            </div>
            <span className="award__detail">{detail(t, a)}</span>
            <span className="sr-only">{fmtList(a.winners.map((w) => w.name))}</span>
          </div>
          <div className="award__confetti" aria-hidden="true">
            {Array.from({ length: 30 }, (_, i) => (
              <i key={i} style={{ ["--i" as string]: i, ["--x" as string]: `${(i * 41) % 100}%`, ["--cc" as string]: ["#FF3D8B", "#3DE0FF", "#FFC53D", "#7CF0A9"][i % 4] }} />
            ))}
          </div>
        </section>
      ) : (
        <section className="finale" aria-live="polite" data-testid="awards-podium">
          <h2 className="finale__title">{t("party.awards.podium")}</h2>
          {rows.length === 0 ? (
            <p className="muted">{t("party.awards.empty")}</p>
          ) : (
            <div className="finale__podium">
              {[rows[1], rows[0], rows[2]].map((r, i) => {
                const place = i === 1 ? 1 : i === 0 ? 2 : 3;
                return r ? (
                  <div key={r.playerId} className={cx("finale__step", `finale__step--${place}`)} style={{ ["--c" as string]: r.color }}>
                    {place === 1 && (
                      <span className="finale__crown">
                        <IconTrophy size="2.6rem" />
                      </span>
                    )}
                    <Avatar name={r.name} color={r.color} size="lg" />
                    <span className="finale__name">{r.name}</span>
                    <span className="finale__pts">{fmtNumber(r.total)}</span>
                    <Badges playerId={r.playerId} name={r.name} tonight={tonight} max={5} />
                    <span className="finale__block">{place}</span>
                  </div>
                ) : (
                  <div key={i} className="finale__spacer" />
                );
              })}
            </div>
          )}
          {awards.length > 0 && (
            <ul className="finale__awards">
              {awards.map((x) => (
                <li key={x.id} style={{ ["--ac" as string]: AWARD_COLOR[x.id] }}>
                  <IconStar /> <b>{t(`party.award.${x.id}.name` as MsgKey)}</b> {fmtList(x.winners.map((w) => w.name))}
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      <footer className="awards__foot">
        <span className="awards__hint">{t("party.awards.hint")}</span>
        <div className="row">
          {step > 0 && (
            <Button variant="ghost" onClick={prev}>
              {t("party.awards.prev")}
            </Button>
          )}
          <Button variant={last ? "primary" : "gold"} size="xl" onClick={next} autoFocusNav>
            {last ? t("party.awards.close") : step === awards.length - 1 ? t("party.awards.toPodium") : t("party.awards.next")}
          </Button>
        </div>
      </footer>
    </div>,
    document.body,
  );
}
