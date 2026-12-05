/**
 * Wiring to sibling modules (audio W3, platform W1). Kept in one place so the harness can override.
 */
import type { Player } from "../audio/types";
import type { Platform } from "../platform/types";
import { getAudioEngine } from "../audio";
import { platform as defaultPlatform } from "../platform";

export function getPlatform(): Platform {
  return defaultPlatform;
}

export function createPlayer(): Player {
  return getAudioEngine().createPlayer();
}

/** Decode any audio file to mono samples (for the waveform). */
export async function decodeMono(buf: ArrayBuffer): Promise<{ samples: Float32Array; sampleRate: number }> {
  const ctx = new OfflineAudioContext(1, 1, 44100);
  const ab = await ctx.decodeAudioData(buf.slice(0));
  const chans: Float32Array[] = [];
  for (let c = 0; c < ab.numberOfChannels; c++) chans.push(ab.getChannelData(c));
  let samples = chans[0];
  if (chans.length > 1) {
    samples = new Float32Array(chans[0].length);
    for (const ch of chans) for (let i = 0; i < ch.length; i++) samples[i] += ch[i] / chans.length;
  }
  return { samples, sampleRate: ab.sampleRate };
}
