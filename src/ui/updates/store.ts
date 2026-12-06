/** Update notifications state: background check, download + install, "What's new" after an update. */
import { create } from "zustand";
import { platform } from "../../platform";
import type { UpdateInfo, UpdateProgress, UpdatesApi } from "../../platform/types";
import { whatsNewDecision } from "./logic";

export const AUTO_CHECK_KEY = "updates.autoCheck";
export const LAST_RUN_KEY = "updates.lastRunVersion";

export type DownloadPhase = "idle" | "downloading" | "ready" | "installing" | "error";

export interface UpdatesState {
  loaded: boolean;
  currentVersion: string;
  autoCheck: boolean;
  info: UpdateInfo | null;
  checking: boolean;
  /** last manual-check failure (background checks stay silent) */
  checkError: string | null;
  lastChecked: number;
  /** "Later" hides the pill for this version until the next start */
  dismissed: string | null;
  dialogOpen: boolean;
  phase: DownloadPhase;
  progress: UpdateProgress | null;
  path: string | null;
  downloadError: string | null;
  /** set once after an update: show What's new for versions in (from, to] */
  whatsNew: { from: string; to: string } | null;

  init(): Promise<void>;
  check(manual?: boolean): Promise<UpdateInfo | null>;
  setAutoCheck(on: boolean): void;
  openDialog(): void;
  later(): void;
  download(): Promise<void>;
  install(): Promise<void>;
  closeWhatsNew(): void;
}

const api = (): UpdatesApi | undefined => platform.updates;
const msg = (e: unknown) => String((e as Error)?.message ?? e);

export const useUpdates = create<UpdatesState>((set, get) => ({
  loaded: false,
  currentVersion: "",
  autoCheck: true,
  info: null,
  checking: false,
  checkError: null,
  lastChecked: 0,
  dismissed: null,
  dialogOpen: false,
  phase: "idle",
  progress: null,
  path: null,
  downloadError: null,
  whatsNew: null,

  async init() {
    if (get().loaded) return;
    const u = api();
    const autoCheck = await platform.getSetting<boolean>(AUTO_CHECK_KEY, true).catch(() => true);
    const currentVersion = u ? await u.currentVersion().catch(() => "") : "";
    const lastRun = await platform.getSetting<string | null>(LAST_RUN_KEY, null).catch(() => null);
    let whatsNew: UpdatesState["whatsNew"] = null;
    if (currentVersion) {
      const d = whatsNewDecision(lastRun, currentVersion);
      if (d === "show" && lastRun) whatsNew = { from: lastRun, to: currentVersion };
      else if (d === "remember") void platform.setSetting(LAST_RUN_KEY, currentVersion).catch(() => undefined);
    }
    set({ loaded: true, autoCheck: autoCheck !== false, currentVersion, whatsNew });
  },

  async check(manual = false) {
    const u = api();
    if (!u || get().checking) return get().info;
    set({ checking: true, ...(manual ? { checkError: null } : {}) });
    try {
      const info = await u.check(manual);
      set({ info, checking: false, lastChecked: Date.now(), checkError: null, ...(manual ? { dismissed: null } : {}) });
      return info;
    } catch (e) {
      // offline / rate-limited: silent unless the user asked
      set({ checking: false, ...(manual ? { checkError: msg(e) } : {}) });
      return null;
    }
  },

  setAutoCheck(on) {
    set({ autoCheck: on });
    void platform.setSetting(AUTO_CHECK_KEY, on).catch(() => undefined);
  },

  openDialog() {
    set({ dialogOpen: true });
  },

  later() {
    const { info, phase } = get();
    set({ dialogOpen: false, ...(phase === "downloading" ? {} : { dismissed: info?.version ?? null }) });
  },

  async download() {
    const u = api();
    const info = get().info;
    if (!u || !info?.available || get().phase === "downloading") return;
    set({ phase: "downloading", progress: { received: 0, total: info.sizeBytes }, downloadError: null, path: null });
    try {
      const path = await u.download(info, (p) => set({ progress: p }));
      set({ phase: "ready", path });
    } catch (e) {
      set({ phase: "error", downloadError: msg(e) });
    }
  },

  async install() {
    const u = api();
    const path = get().path;
    if (!u || !path) return;
    set({ phase: "installing" });
    try {
      await u.install(path);
    } catch (e) {
      set({ phase: "error", downloadError: msg(e) });
    }
  },

  closeWhatsNew() {
    const to = get().whatsNew?.to;
    set({ whatsNew: null });
    if (to) void platform.setSetting(LAST_RUN_KEY, to).catch(() => undefined);
  },
}));
