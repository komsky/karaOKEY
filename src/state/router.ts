import { create } from "zustand";
import type { SongEntry } from "../chart/types";
import type { ScoreState } from "../score/types";
import type { PlayerSetup } from "../ui/deps";

/** Where a sing session came from decides where "continue" goes. */
export type SingOrigin = "quick" | "party";

export type Route =
  | { name: "library" }
  | { name: "import"; tab?: "suno" | "files" }
  | { name: "settings" }
  | { name: "setup" }
  | { name: "micCheck" }
  | { name: "party" }
  | { name: "nextUp" }
  | { name: "leaderboard"; final?: boolean }
  | { name: "sing"; entry: SongEntry; players: PlayerSetup[]; origin: SingOrigin; practice?: boolean }
  | { name: "results"; entry: SongEntry; players: PlayerSetup[]; results: ScoreState[]; origin: SingOrigin }
  | { name: "editor"; entry: SongEntry };

export type RouteName = Route["name"];

interface RouterState {
  stack: Route[];
  route: Route;
  /** push a new screen */
  go(r: Route): void;
  /** replace the current screen */
  replace(r: Route): void;
  /** go back one screen (no-op at root) */
  back(): void;
  /** clear stack to a top-level tab */
  tab(r: Route): void;
}

const ROOT: Route = { name: "library" };

export const useRouter = create<RouterState>((set, get) => ({
  stack: [ROOT],
  route: ROOT,
  go: (r) => set((s) => ({ stack: [...s.stack, r], route: r })),
  replace: (r) =>
    set((s) => {
      const stack = [...s.stack.slice(0, -1), r];
      return { stack, route: r };
    }),
  back: () => {
    const { stack } = get();
    if (stack.length <= 1) return;
    const next = stack.slice(0, -1);
    set({ stack: next, route: next[next.length - 1] });
  },
  tab: (r) => set({ stack: r.name === "library" ? [r] : [ROOT, r], route: r }),
}));

/** Screens that own the keyboard completely (no global arrow navigation / Esc). */
export function isImmersive(name: RouteName) {
  return name === "sing" || name === "editor" || name === "results";
}
