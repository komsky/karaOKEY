import { useCallback, useEffect, useRef, useState } from "react";
import type { MicInput, PitchFrame } from "../../audio/types";
import { getAudioEngine } from "../deps";

export type MicStatus = "opening" | "live" | "error" | "off";

export interface MicStream {
  status: MicStatus;
  error?: string;
  /** subscribe to live pitch frames (does not re-render) */
  subscribe(cb: (f: PitchFrame) => void): () => void;
  /** number of input channels the device reported, when known */
  channel: number;
}

/** ctx time of "now as heard": lets frame.t + latency map back to ctx time */
export function heardClock() {
  const ctx = getAudioEngine().ctx as AudioContext & { outputLatency?: number };
  const out = (ctx.outputLatency || 0) || ctx.baseLatency || 0;
  return () => ctx.currentTime - out;
}

export function micErrorText(e: unknown): string {
  const name = (e as { name?: string })?.name;
  if (name === "NotAllowedError" || name === "SecurityError")
    return "Mic access is blocked. In Windows open Settings > Privacy & security > Microphone and allow desktop apps to use it.";
  if (name === "NotFoundError" || name === "OverconstrainedError") return "That microphone isn't connected. Plug it in or pick another one.";
  if (name === "NotReadableError" || name === "AbortError")
    return "Windows won't hand over the mic. Another app may be using it exclusively, or the device needs replugging.";
  return "Couldn't open the mic: " + String((e as Error)?.message ?? e);
}

/** Open one mic (no DSP) while mounted and fan its pitch frames out to subscribers. */
export function useMicStream(deviceId: string | undefined, channel = 0, enabled = true): MicStream {
  const [status, setStatus] = useState<MicStatus>(enabled ? "opening" : "off");
  const [error, setError] = useState<string>();
  const listeners = useRef(new Set<(f: PitchFrame) => void>());

  useEffect(() => {
    if (!enabled) {
      setStatus("off");
      return;
    }
    let cancelled = false;
    let mic: MicInput | null = null;
    let un: (() => void) | null = null;
    setStatus("opening");
    setError(undefined);
    const eng = getAudioEngine();
    void eng.resume().catch(() => undefined);
    eng
      .openMic({ deviceId: deviceId && deviceId !== "default" ? deviceId : undefined, channel, songClock: heardClock() })
      .then((m) => {
        if (cancelled) return m.stop();
        mic = m;
        un = m.onFrame((f) => {
          for (const cb of listeners.current) cb(f);
        });
        setStatus("live");
      })
      .catch((e) => {
        if (cancelled) return;
        setError(micErrorText(e));
        setStatus("error");
      });
    return () => {
      cancelled = true;
      un?.();
      mic?.stop();
    };
  }, [deviceId, channel, enabled]);

  const subscribe = useCallback((cb: (f: PitchFrame) => void) => {
    listeners.current.add(cb);
    return () => {
      listeners.current.delete(cb);
    };
  }, []);

  return { status, error, subscribe, channel };
}

/** true while the user prefers reduced motion */
export function useReducedMotion() {
  const [r, setR] = useState(() => typeof matchMedia !== "undefined" && matchMedia("(prefers-reduced-motion: reduce)").matches);
  useEffect(() => {
    const m = matchMedia("(prefers-reduced-motion: reduce)");
    const on = () => setR(m.matches);
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, []);
  return r;
}
