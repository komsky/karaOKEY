import { useRouter, type RouteName } from "../state/router";
import { useParty } from "../state/party";
import { useSettings } from "../state/settings";
import { platform } from "./deps";
import { cx } from "./components";
import { IconExpand, IconImport, IconLibrary, IconParty, IconSettings } from "./Icons";

const TABS: { name: RouteName; label: string; icon: React.ReactNode }[] = [
  { name: "library", label: "Library", icon: <IconLibrary /> },
  { name: "party", label: "Party", icon: <IconParty /> },
  { name: "import", label: "Add songs", icon: <IconImport /> },
  { name: "settings", label: "Settings", icon: <IconSettings /> },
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

export function TopBar() {
  const route = useRouter((s) => s.route.name);
  const tab = useRouter((s) => s.tab);
  const players = useParty((s) => s.players.length);
  const queued = useParty((s) => s.queue.length);
  const fullscreen = useSettings((s) => s.fullscreen);
  const active: RouteName = route === "nextUp" || route === "leaderboard" ? "party" : route === "micCheck" ? "settings" : route;
  return (
    <header className="topbar">
      <Logo />
      <nav className="topbar__nav" aria-label="Main">
        {TABS.map((t) => (
          <button
            key={t.name}
            type="button"
            className={cx("topbar__tab", active === t.name && "is-active")}
            aria-current={active === t.name ? "page" : undefined}
            onClick={() => tab({ name: t.name } as never)}
          >
            {t.icon}
            {t.label}
          </button>
        ))}
      </nav>
      <div className="topbar__right">
        {(players > 0 || queued > 0) && (
          <button type="button" className="party-chip" onClick={() => tab({ name: "party" })}>
            <span className="party-chip__dot" />
            Party night · {players} {players === 1 ? "singer" : "singers"} · {queued} queued
          </button>
        )}
        <button
          type="button"
          className="topbar__icon"
          aria-label={fullscreen ? "Exit fullscreen (F11)" : "Fullscreen (F11)"}
          title="Fullscreen (F11)"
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
