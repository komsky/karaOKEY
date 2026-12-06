import { useEffect, useLayoutEffect, useRef } from "react";
import { useRouter, type RouteName } from "../state/router";
import { focusFirst } from "./nav";
import { useParty } from "../state/party";
import { useSettings } from "../state/settings";
import { platform } from "./deps";
import { cx } from "./components";
import { IconExpand, IconImport, IconLibrary, IconParty, IconSettings } from "./Icons";
import { useT, type MsgKey } from "../i18n";

const TABS: { name: RouteName; label: MsgKey; icon: React.ReactNode }[] = [
  { name: "library", label: "nav.library", icon: <IconLibrary /> },
  { name: "party", label: "nav.party", icon: <IconParty /> },
  { name: "import", label: "nav.import", icon: <IconImport /> },
  { name: "settings", label: "nav.settings", icon: <IconSettings /> },
];

export function Logo() {
  return (
    <div className="logo" aria-label="KaraOKEY">
      <span className="logo__mark" aria-hidden="true">
        <svg viewBox="0 0 32 32" width="100%" height="100%">
          <defs>
            <linearGradient id="logo-g" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0" stopColor="#FF3D8B" />
              <stop offset="1" stopColor="#3DE0FF" />
            </linearGradient>
          </defs>
          <rect x="1" y="1" width="30" height="30" rx="9" fill="url(#logo-g)" />
          <rect x="12.5" y="6" width="7" height="12" rx="3.5" fill="#0E0B1F" />
          <path d="M9 15.5a7 7 0 0 0 14 0M16 22.5V26" stroke="#0E0B1F" strokeWidth="2.4" fill="none" strokeLinecap="round" />
        </svg>
      </span>
      <span className="logo__text" aria-hidden="true">
        Kara<b>OKEY</b>
      </span>
    </div>
  );
}

/** set while a top-bar tab click changes the route (focus may stay on the tab then) */
let viaTab = false;

/**
 * Esc / back from Settings, Add songs or Party lands focus in the content (the library card you
 * were on), not on the top-bar tab that opened the screen.
 */
function useFocusContentOnBack(route: RouteName) {
  useEffect(() => {
    if (viaTab) {
      viaTab = false;
      return;
    }
    const t = setTimeout(() => {
      const a = document.activeElement;
      if (a && a !== document.body && !a.closest(".topbar") && document.contains(a)) return;
      const main = document.querySelector<HTMLElement>("main[data-screen]");
      if (main && !document.querySelector("[data-nav-scope]")) focusFirst(main);
    }, 80);
    return () => clearTimeout(t);
  }, [route]);
}

/**
 * Toasts dock in the top bar, right of the nav (over the party chip and the fullscreen button), so they
 * never cover screen content. Publishes the room there as --toast-room for `.k-toasts--bar`.
 */
function useToastRoom(nav: React.RefObject<HTMLElement | null>) {
  useLayoutEffect(() => {
    const el = nav.current;
    if (!el) return;
    const root = document.documentElement;
    const update = () => {
      const gap = parseFloat(getComputedStyle(el.parentElement ?? el).columnGap) || 0;
      const pad = parseFloat(getComputedStyle(el.parentElement ?? el).paddingRight) || 0;
      root.style.setProperty("--toast-room", `${Math.max(0, Math.floor(innerWidth - el.getBoundingClientRect().right - gap - pad))}px`);
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    addEventListener("resize", update);
    return () => {
      ro.disconnect();
      removeEventListener("resize", update);
      root.style.removeProperty("--toast-room");
    };
  }, [nav]);
}

export function TopBar() {
  const route = useRouter((s) => s.route.name);
  const navRef = useRef<HTMLElement>(null);
  useToastRoom(navRef);
  const t = useT();
  useFocusContentOnBack(route);
  const tab = useRouter((s) => s.tab);
  const players = useParty((s) => s.players.length);
  const queued = useParty((s) => s.queue.length);
  const fullscreen = useSettings((s) => s.fullscreen);
  const active: RouteName = route === "nextUp" || route === "leaderboard" ? "party" : route === "micCheck" ? "settings" : route;
  return (
    <header className="topbar">
      <Logo />
      <nav ref={navRef} className="topbar__nav" aria-label={t("nav.main")}>
        {TABS.map((x) => (
          <button
            key={x.name}
            type="button"
            className={cx("topbar__tab", active === x.name && "is-active")}
            aria-current={active === x.name ? "page" : undefined}
            onClick={() => {
              if (x.name !== route) viaTab = true;
              tab({ name: x.name } as never);
            }}
          >
            {x.icon}
            {t(x.label)}
          </button>
        ))}
      </nav>
      <div className="topbar__right">
        {(players > 0 || queued > 0) && (
          <button type="button" className="party-chip" onClick={() => tab({ name: "party" })}>
            <span className="party-chip__dot" />
            <span className="party-chip__text">
              {t("nav.partyChip", { singers: t("common.singers", { count: players }), queued: t("nav.queued", { count: queued }) })}
            </span>
          </button>
        )}
        <button
          type="button"
          className="topbar__icon"
          aria-label={fullscreen ? t("nav.exitFullscreen") : t("nav.fullscreen")}
          title={t("nav.fullscreen")}
          onClick={async () => {
            const on = !useSettings.getState().fullscreen;
            useSettings.getState().set("fullscreen", on);
            await platform.setFullscreen(on).catch(() => undefined);
          }}
        >
          <IconExpand />
        </button>
      </div>
    </header>
  );
}
