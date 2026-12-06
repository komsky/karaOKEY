/** Guest reaction icons (no emoji): filled SVGs, 24x24, shared look with the phone page (public/guest.html). */
import type { SVGProps } from "react";
import type { GuestReactionKind } from "../../platform";
import { t } from "../../i18n";

export const REACTION_META: Record<GuestReactionKind, { label: string; color: string }> = {
  clap: { get label() { return t("react.clap"); }, color: "#FFC53D" },
  heart: { get label() { return t("react.heart"); }, color: "#FF3D8B" },
  fire: { get label() { return t("react.fire"); }, color: "#FF8A3D" },
  laugh: { get label() { return t("react.laugh"); }, color: "#3DE0FF" },
};

export function ReactionIcon({ kind, size = "1.2em", ...rest }: SVGProps<SVGSVGElement> & { kind: GuestReactionKind; size?: string | number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" focusable="false" {...rest}>
      {kind === "heart" && <path fill="currentColor" d="M12 20.5s-7.5-4.6-9.3-9.2C1.4 8 3.4 4.5 6.9 4.5c2 0 3.4 1.1 5.1 3 1.7-1.9 3.1-3 5.1-3 3.5 0 5.5 3.5 4.2 6.8-1.8 4.6-9.3 9.2-9.3 9.2z" />}
      {kind === "fire" && (
        <>
          <path fill="currentColor" d="M12 22c-4 0-7-2.8-7-6.6 0-3.2 2-5.4 3.8-7.3.4 1.6 1.2 2.7 2.3 3.2C11 7.6 12.3 4.4 15 2c.2 3 1.5 4.7 2.7 6.3 1.2 1.6 2.3 3.2 2.3 5.6C20 18.7 16.6 22 12 22z" />
          <path fill="#fff" fillOpacity=".55" d="M12 20c-1.7 0-3-1.2-3-2.8 0-1.5 1-2.5 2-3.6.3 1 .8 1.5 1.4 1.7.2-1.4.8-2.6 1.9-3.6.2 1.4.8 2.2 1.3 3 .5.7.9 1.4.9 2.4C16.5 18.8 14.6 20 12 20z" />
        </>
      )}
      {kind === "laugh" && (
        <>
          <circle cx="12" cy="12" r="9.5" fill="currentColor" />
          <path d="M7.3 9.6q1.4-1.8 2.8 0M13.9 9.6q1.4-1.8 2.8 0" fill="none" stroke="#0E0B1F" strokeWidth="1.8" strokeLinecap="round" />
          <path d="M6.8 13h10.4a5.2 5.2 0 0 1-10.4 0z" fill="#0E0B1F" />
        </>
      )}
      {kind === "clap" && (
        <>
          <path fill="currentColor" d="M8.6 20.2 4.7 13.5a1.6 1.6 0 0 1 2.8-1.6l1.4 2.4-3.1-5.4a1.6 1.6 0 0 1 2.8-1.6l3.1 5.4-.7-1.2a1.6 1.6 0 0 1 2.8-1.6l2.7 4.6c1.6 2.8.7 6.4-2.1 8-2.4 1.4-5.3.6-6.6-2.3z" />
          <path d="M14.6 2.6l.6 2.2M19.2 4.2l-1.4 1.8M21.4 8.6l-2.2.4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
        </>
      )}
    </svg>
  );
}
