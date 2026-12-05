/** Silent Player that just runs a clock. Used when there is no audio (dev fixtures) or audio failed to load. */
import type { Mixer, Player } from "../audio/types";

export function createClockPlayer(duration: number): Player {
  let base = 0; // song time at startedAt
  let startedAt = 0;
  let playing = false;
  let rate = 1;
  let endTimer = 0;
  const ended = new Set<() => void>();
  const now = () => (playing ? base + ((performance.now() - startedAt) / 1000) * rate : base);
  const armEnd = () => {
    clearTimeout(endTimer);
    if (playing) endTimer = window.setTimeout(() => {
      base = duration;
      playing = false;
      ended.forEach((cb) => cb());
    }, Math.max(0, ((duration - base) / rate) * 1000));
  };
  return {
    async load() {},
    play(from?: number) {
      if (from !== undefined) base = from;
      startedAt = performance.now();
      playing = true;
      armEnd();
    },
    pause() {
      base = now();
      playing = false;
      armEnd();
    },
    seek(sec: number) {
      base = sec;
      startedAt = performance.now();
      armEnd();
    },
    setRate(r: number) {
      base = now();
      startedAt = performance.now();
      rate = r;
      armEnd();
    },
    now,
    get duration() {
      return duration;
    },
    get playing() {
      return playing;
    },
    setMixer(_m: Partial<Mixer>) {},
    onEnded(cb) {
      ended.add(cb);
      return () => ended.delete(cb);
    },
    dispose() {
      clearTimeout(endTimer);
      playing = false;
      ended.clear();
    },
  };
}
