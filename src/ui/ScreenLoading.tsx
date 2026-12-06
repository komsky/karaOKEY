/**
 * Suspense fallback for a code-split screen (see ui/lazy.ts): invisible for the first ~200 ms (no
 * flash on fast loads), then a soft spinner; when the screen arrives it restores keyboard focus
 * (the router's focus pass may have run while the chunk was still loading).
 */
import { useEffect } from "react";
import { focusFirst } from "./nav";
import { t } from "../i18n";

export function ScreenLoading({ immersive = false }: { immersive?: boolean }) {
  useEffect(
    () => () => {
      // the screen replaced us: give it focus if nothing has it (remote / gamepad users)
      setTimeout(() => {
        const main = document.querySelector<HTMLElement>("[data-screen]");
        const a = document.activeElement;
        if (main && (!a || a === document.body || !document.contains(a))) focusFirst(main);
      }, 0);
    },
    [],
  );
  return (
    <div className={"screen-loading" + (immersive ? " screen-loading--immersive" : "")} role="status" aria-busy="true">
      <span className="screen-loading__spinner" aria-hidden="true" />
      <span className="screen-loading__label">{t("common.loading")}</span>
    </div>
  );
}
