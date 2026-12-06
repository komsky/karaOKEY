import { useCallback, useEffect, useState } from "react";
import type { MicDevice } from "../audio/types";
import { getAudioEngine } from "./deps";
import { t } from "../i18n";

/** List microphones via the audio engine (labels appear once mic permission was granted). */
export function useMics() {
  const [mics, setMics] = useState<MicDevice[]>([]);
  const [loading, setLoading] = useState(true);
  const refresh = useCallback(async (askPermission = false) => {
    setLoading(true);
    try {
      if (askPermission) {
        const s = await navigator.mediaDevices?.getUserMedia({ audio: true }).catch(() => null);
        s?.getTracks().forEach((t) => t.stop());
      }
      const list = await getAudioEngine().listMics();
      setMics(list);
    } catch {
      setMics([]);
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => {
    void refresh();
    const onChange = () => void refresh();
    navigator.mediaDevices?.addEventListener?.("devicechange", onChange);
    return () => navigator.mediaDevices?.removeEventListener?.("devicechange", onChange);
  }, [refresh]);
  return { mics, loading, refresh };
}

export function micOptions(mics: MicDevice[]) {
  const opts = [{ value: "default", label: t("mic.systemDefault") }];
  for (const m of mics) if (m.deviceId && m.deviceId !== "default") opts.push({ value: m.deviceId, label: m.label || t("mic.microphone") });
  return opts;
}

export const DIFFICULTY_OPTIONS = [
  { value: "easy" as const, get label() { return t("diff.easy"); } },
  { value: "normal" as const, get label() { return t("diff.normal"); } },
  { value: "hard" as const, get label() { return t("diff.hard"); } },
];

export const CHANNEL_OPTIONS = [
  { value: "0", get label() { return t("mic.chLeft"); } },
  { value: "1", get label() { return t("mic.chRight"); } },
];
