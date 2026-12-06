/** Sibling modules used by the stage (W3 audio, W4 score, W1 platform). */
import { getAudioEngine, createFakeMic } from "@/audio";
import { createScorer, ratingTitle, noteWeight } from "@/score";
import { platform } from "@/platform";
import type { MicInput } from "../audio/types";
import type { Song } from "../chart/types";

export { getAudioEngine, createScorer, ratingTitle, noteWeight, platform };

/** Simulated singer for demo mode (W3 fake mic following the chart). */
export function createDemoMic(o: { song: Song; trackIndex: number; songClock: () => number; skill: number; seed: number; transpose?: number; noiseCents?: number }): MicInput {
  return createFakeMic({ song: o.song, trackIndex: o.trackIndex, songClock: o.songClock, skill: o.skill, seed: o.seed, transpose: o.transpose, noiseCents: o.noiseCents });
}
