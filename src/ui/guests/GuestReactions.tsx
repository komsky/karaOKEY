/**
 * Party overlay layer around the sing screen: guest reactions float up from the bottom of the TV,
 * plus a small "skip votes" chip (the host decides; the stage's own quit is the skip).
 * Pointer-events none: never blocks the stage.
 */
import { useEffect, useState } from "react";
import { useParty } from "../../state/party";
import { useGuests } from "./store";
import { REACTION_META, ReactionIcon } from "./icons";
import "./guests.css";
import { useT } from "../../i18n";

const TTL = 4200;

export function GuestReactions() {
  const running = useGuests((s) => s.running);
  const reactions = useGuests((s) => s.reactions);
  const skip = useGuests((s) => s.skip);
  const current = useParty((s) => s.current);
  const t = useT();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!reactions.length) return;
    const iv = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(iv);
  }, [reactions.length]);
  if (!running) return null;
  const live = reactions.filter((r) => now - r.at < TTL);
  const votes = current && skip.itemId === current.id ? skip.voters.length : 0;
  return (
    <div className="greact" aria-hidden={live.length === 0 && votes === 0} data-testid="guest-reactions">
      {live.map((r) => (
        <div key={r.id} className={`greact__item greact__item--${r.kind}`} style={{ left: `${r.x * 100}%`, color: REACTION_META[r.kind].color }} role="img" aria-label={`${r.name}: ${REACTION_META[r.kind].label}`}>
          <ReactionIcon kind={r.kind} size="100%" />
          <span className="greact__name">{r.name}</span>
        </div>
      ))}
      {votes > 0 && (
        <div className="greact__skip" role="status">
          {t("guest.skipVotes", { count: votes })}
        </div>
      )}
    </div>
  );
}
