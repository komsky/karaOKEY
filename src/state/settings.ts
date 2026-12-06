import { create } from "zustand";
import type { Difficulty } from "../score/types";
import { platform, getAudioEngine } from "../ui/deps";
import { t, setLanguage, getLangSetting, type LangSetting } from "../i18n";

export interface Settings {
  playerName: string;
  micDeviceId?: string;
  micChannel: number;
  /** manual / calibrated latency per mic deviceId, ms */
  micLatency: Record<string, number>;
  defaultDifficulty: Difficulty;
  /** guide vocal default volume, 0..100 */
  guideVolume: number;
  sunoToken: string;
  fullscreen: boolean;
  /** first-run setup wizard finished (or skipped) */
  firstRunDone: boolean;
  /** global UI scale for TV distance (sing screen scales by itself) */
  uiScale: UiScale;
  /** UI language: "auto" follows the OS / browser language */
  language: LangSetting;
}

export type UiScale = "s" | "m" | "l" | "xl";
export const UI_SCALES: { value: UiScale; label: string; factor: number; hint: string }[] = [
  { value: "s", label: "S", factor: 0.85, get hint() { return t("scale.s"); } },
  { value: "m", label: "M", factor: 1, get hint() { return t("scale.m"); } },
  { value: "l", label: "L", factor: 1.18, get hint() { return t("scale.l"); } },
  { value: "xl", label: "XL", factor: 1.36, get hint() { return t("scale.xl"); } },
];
export function uiScaleFactor(v: UiScale | undefined): number {
  return UI_SCALES.find((s) => s.value === v)?.factor ?? 1;
}

export const DEFAULT_SETTINGS: Settings = {
  playerName: "Singer 1",
  micDeviceId: undefined,
  micChannel: 0,
  micLatency: {},
  defaultDifficulty: "easy",
  guideVolume: 30,
  sunoToken: "",
  fullscreen: false,
  firstRunDone: false,
  uiScale: "m",
  language: getLangSetting(),
};

export { DEFAULT_LATENCY_MS } from "../audio";

/** the audio engine owns per-device latency (localStorage); we mirror it for rendering */
function engineLatencies(): Record<string, number> {
  try {
    return JSON.parse(localStorage.getItem("karaokey.micLatencyMs") || "{}") || {};
  } catch {
    return {};
  }
}

interface SettingsState extends Settings {
  loaded: boolean;
  load(): Promise<void>;
  set<K extends keyof Settings>(key: K, value: Settings[K]): void;
  latencyFor(deviceId?: string): number;
  setLatency(deviceId: string | undefined, ms: number): void;
}

const KEYS = Object.keys(DEFAULT_SETTINGS) as (keyof Settings)[];

export const useSettings = create<SettingsState>((set, get) => ({
  ...DEFAULT_SETTINGS,
  loaded: false,
  async load() {
    const entries = await Promise.all(
      KEYS.map(async (k) => [k, await platform.getSetting(k, DEFAULT_SETTINGS[k]).catch(() => DEFAULT_SETTINGS[k])] as const),
    );
    const guide = await platform.getSetting<number | null>("stage.guideVolume", null).catch(() => null);
    set({
      ...Object.fromEntries(entries),
      ...(typeof guide === "number" ? { guideVolume: Math.round(guide * 100) } : {}),
      micLatency: engineLatencies(),
      loaded: true,
    } as Partial<SettingsState>);
    setLanguage(get().language);
  },
  set(key, value) {
    set({ [key]: value } as Partial<SettingsState>);
    if (key === "language") setLanguage(value as LangSetting);
    void platform.setSetting(key, value).catch(() => undefined);
    // the sing screen reads its guide volume (0..1) from this key
    if (key === "guideVolume") void platform.setSetting("stage.guideVolume", (value as number) / 100).catch(() => undefined);
  },
  latencyFor(deviceId) {
    void get().micLatency; // re-render dependency
    return getAudioEngine().getLatency(deviceId ?? "default");
  },
  setLatency(deviceId, ms) {
    getAudioEngine().setLatency(deviceId ?? "default", Math.round(ms));
    set({ micLatency: engineLatencies() });
  },
}));
