import { useCallback, useEffect, useState } from "react";
import type { MicDevice } from "../audio/types";
import { getAudioEngine } from "./deps";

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
  const opts = [{ value: "default", label: "System default mic" }];
  for (const m of mics) if (m.deviceId && m.deviceId !== "default") opts.push({ value: m.deviceId, label: m.label || "Microphone" });
  return opts;
}

export const DIFFICULTY_OPTIONS = [
  { value: "easy" as const, label: "Easy" },
  { value: "normal" as const, label: "Normal" },
  { value: "hard" as const, label: "Hard" },
];

export const CHANNEL_OPTIONS = [
  { value: "0", label: "Left / mono" },
  { value: "1", label: "Right" },
];
