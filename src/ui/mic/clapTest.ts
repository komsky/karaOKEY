import { getAudioEngine } from "../deps";
import { heardClock } from "./useMicStream";
import { detectClapDelay } from "./notes";

export const CLAP_COUNT_IN = 4;
export const CLAP_BEATS = 8;
const SPACING = 0.75; // 80 BPM

/**
 * Clap test (fallback when the beep calibration hears nothing): play a click track through the
 * speakers, the singer claps along into the mic; the delay between each click and the clap
 * the mic hears is the round-trip latency. onBeat(i) fires on each click (count-in = negative).
 */
export async function runClapTest(
  deviceId: string | undefined,
  channel: number,
  onBeat: (i: number) => void,
  signal?: AbortSignal,
): Promise<number | null> {
  const eng = getAudioEngine();
  await eng.resume().catch(() => undefined);
  const ctx = eng.ctx;
  const mic = await eng.openMic({ deviceId: deviceId && deviceId !== "default" ? deviceId : undefined, channel, songClock: heardClock() });
  const frames: { c: number; db: number }[] = [];
  // frame.t = centre ctx time - latency (see engine.openMic with a heard-time clock)
  const un = mic.onFrame((f) => frames.push({ c: f.t + mic.latencyMs / 1000, db: f.db }));
  const out = ctx.createGain();
  out.gain.value = 0.8;
  out.connect(ctx.destination);
  const timers: ReturnType<typeof setTimeout>[] = [];
  try {
    const T0 = ctx.currentTime + 1.2;
    const clicks: number[] = [];
    const total = CLAP_COUNT_IN + CLAP_BEATS;
    for (let i = 0; i < total; i++) {
      const t = T0 + i * SPACING;
      const countIn = i < CLAP_COUNT_IN;
      if (!countIn) clicks.push(t);
      const osc = ctx.createOscillator();
      osc.type = "square";
      osc.frequency.value = countIn ? 880 : 1320;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0, 0);
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(0.5, t + 0.002);
      g.gain.exponentialRampToValueAtTime(0.001, t + 0.05);
      osc.connect(g).connect(out);
      osc.start(t - 0.01);
      osc.stop(t + 0.08);
      const beat = countIn ? i - CLAP_COUNT_IN : i - CLAP_COUNT_IN + 1;
      timers.push(setTimeout(() => onBeat(beat), Math.max(0, (t - ctx.currentTime) * 1000)));
    }
    const endAt = T0 + total * SPACING + 0.4;
    while (ctx.currentTime < endAt) {
      if (signal?.aborted) return null;
      await new Promise((r) => setTimeout(r, 50));
    }
    return detectClapDelay({ frames, clicks, quietUntil: T0 - 0.05 });
  } finally {
    timers.forEach(clearTimeout);
    un();
    mic.stop();
    out.disconnect();
  }
}
