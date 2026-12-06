import { Suspense, useEffect } from "react";
import { useRouter, isImmersive, type Route } from "./state/router";
import { useSettings, uiScaleFactor } from "./state/settings";
import { useLibraryStore } from "./state/library";
import { installNav, focusFirst } from "./ui/nav";
import { ToastHost } from "./ui/components";
import { TopBar } from "./ui/TopBar";
import { UpdateHost } from "./ui/updates";
import { StageBackdrop } from "./ui/StageBackdrop";
import { HighScoreBanner } from "./ui/HighScoreBanner";
import { LibraryScreen } from "./ui/screens/LibraryScreen";
import { lazyScreen, prefetchScreens } from "./ui/lazy";
import { ScreenLoading } from "./ui/ScreenLoading";
import { AchievementToasts } from "./party/AchievementsUI";
import { SingScreen, ResultsScreen, EditorScreen, platform } from "./ui/deps";
import { singFinished, singQuit, resultsContinue, editorClosed } from "./state/flow";
import { setPreviewEnabled } from "./ui/preview";
import { listenForSongDrops } from "./platform";
import { toast } from "./state/toasts";
import { useControllerInput } from "./input";
import "./ui/ui.css";
import "./ui/app.css";
import { t } from "./i18n";

// startup timeline (docs/performance.md): the startup bundle is evaluated
if (typeof performance !== "undefined") performance.mark?.("kk:app-eval");
// start reading the song list now, in parallel with the first render (the mount effect reuses it)
if (typeof window !== "undefined") void useLibraryStore.getState().refresh();

// every screen but the library is its own chunk (prefetched when idle; see ui/lazy.ts)
const ImportScreen = lazyScreen(() => import("./ui/screens/ImportScreen"), "ImportScreen");
const SettingsScreen = lazyScreen(() => import("./ui/screens/SettingsScreen"), "SettingsScreen");
const SetupWizard = lazyScreen(() => import("./ui/screens/SetupWizard"), "SetupWizard", false);
const MicCheckScreen = lazyScreen(() => import("./ui/screens/MicCheckScreen"), "MicCheckScreen", false);
const PartyLobby = lazyScreen(() => import("./party/PartyLobby"), "PartyLobby");
const NextUpScreen = lazyScreen(() => import("./party/NextUpScreen"), "NextUpScreen");
const LeaderboardScreen = lazyScreen(() => import("./party/LeaderboardScreen"), "LeaderboardScreen");
const PartySingScreen = lazyScreen(() => import("./party/PartySingScreen"), "PartySingScreen");

/**
 * Show the first-run wizard? Automated browsers (Playwright screenshots of other screens) skip it
 * unless the URL asks for it with ?setup.
 */
function wantsFirstRun(done: boolean) {
  if (/[?&]setup\b/.test(location.search)) return true;
  if (done) return false;
  return !(typeof navigator !== "undefined" && navigator.webdriver);
}

async function toggleFullscreen() {
  const s = useSettings.getState();
  const on = !s.fullscreen;
  s.set("fullscreen", on);
  try {
    await platform.setFullscreen(on);
  } catch {
    /* ignore */
  }
}

export default function App() {
  const route = useRouter((s) => s.route);
  const uiScale = useSettings((s) => s.uiScale);
  useControllerInput();

  // global UI scale (rem-based screens); the sing screen sizes itself by vmin
  useEffect(() => {
    document.documentElement.style.setProperty("--ui-scale", String(uiScaleFactor(uiScale)));
    document.documentElement.dataset.uiScale = uiScale;
  }, [uiScale]);

  useEffect(() => {
    void useSettings
      .getState()
      .load()
      .then(() => {
        const s = useSettings.getState();
        if (s.fullscreen && platform.kind === "tauri") void platform.setFullscreen(true).catch(() => undefined);
        if (wantsFirstRun(s.firstRunDone) && useRouter.getState().route.name === "library") useRouter.getState().go({ name: "setup" });
      });
    void useLibraryStore.getState().refresh();
    const stopPrefetch = prefetchScreens();
    const dispose = installNav({
      enabled: () => !isImmersive(useRouter.getState().route.name),
      onBack: () => useRouter.getState().back(),
    });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "F11") {
        e.preventDefault();
        void toggleFullscreen();
      }
    };
    const onFs = () => {
      if (platform.kind === "web") useSettings.setState({ fullscreen: !!document.fullscreenElement });
    };
    window.addEventListener("keydown", onKey);
    document.addEventListener("fullscreenchange", onFs);
    // drop UltraStar folders/files anywhere on the window
    const unDrop = listenForSongDrops(
      (n) => {
        if (n > 0) toast(t("imp.added", { songs: t("common.songs", { count: n }) }), "ok");
        else toast(t("imp.noneDropped"), "warn");
        void useLibraryStore.getState().refresh();
      },
      (e) => toast(String((e as Error)?.message ?? e), "error"),
    );
    return () => {
      stopPrefetch();
      unDrop();
      dispose();
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("fullscreenchange", onFs);
    };
  }, []);

  // no preview audio while singing/editing; refocus on screen change
  useEffect(() => {
    setPreviewEnabled(!isImmersive(route.name));
    if (isImmersive(route.name)) return;
    const t = setTimeout(() => {
      const main = document.querySelector<HTMLElement>("[data-screen]");
      const a = document.activeElement;
      if (main && (!a || a === document.body || !document.contains(a))) focusFirst(main);
    }, 60);
    return () => clearTimeout(t);
  }, [route]);

  if (isImmersive(route.name)) {
    return (
      <div className="app app--immersive">
        <Suspense fallback={<ScreenLoading immersive />}>
          <Immersive route={route} />
        </Suspense>
        <ToastHost />
      </div>
    );
  }

  if (route.name === "setup") {
    return (
      <div className="app">
        <StageBackdrop />
        <main className="app__main app__main--wizard" data-screen="setup">
          <Suspense fallback={<ScreenLoading />}>
            <SetupWizard />
          </Suspense>
        </main>
        <ToastHost place="wizard" />
      </div>
    );
  }

  return (
    <div className="app">
      <StageBackdrop />
      <TopBar />
      <UpdateHost />
      <main className="app__main" key={route.name} data-screen={route.name}>
        <Suspense fallback={<ScreenLoading />}>
          <Screen route={route} />
        </Suspense>
      </main>
      <ToastHost place="bar" />
    </div>
  );
}

function Screen({ route }: { route: Route }) {
  switch (route.name) {
    case "library":
      return <LibraryScreen />;
    case "import":
      return <ImportScreen />;
    case "settings":
      return <SettingsScreen />;
    case "micCheck":
      return <MicCheckScreen />;
    case "party":
      return <PartyLobby />;
    case "nextUp":
      return <NextUpScreen />;
    case "leaderboard":
      return <LeaderboardScreen final={route.final} />;
    default:
      return null;
  }
}

function Immersive({ route }: { route: Route }) {
  switch (route.name) {
    case "sing": {
      const Sing = route.origin === "party" ? PartySingScreen : SingScreen;
      return (
        <Sing
          key={route.entry.id + route.players.map((p) => p.name).join()}
          entry={route.entry}
          players={route.players}
          practice={route.practice}
          onFinish={(results) => singFinished(route.entry, route.players, results, route.origin, { practice: route.practice })}
          onQuit={() => singQuit(route.origin)}
        />
      );
    }
    case "results":
      return (
        <>
          <ResultsScreen entry={route.entry} players={route.players} results={route.results} onContinue={() => resultsContinue(route.origin)} />
          <HighScoreBanner entry={route.entry} players={route.players} results={route.results} />
          {route.origin === "party" && <AchievementToasts />}
        </>
      );
    case "editor":
      return <EditorScreen entry={route.entry} onClose={(saved) => editorClosed(saved)} />;
    default:
      return null;
  }
}
