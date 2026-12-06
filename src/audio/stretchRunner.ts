/**
 * Runs a WSOLA stretch of an AudioBuffer in a Web Worker (falls back to the main thread when
 * workers are unavailable) and returns a new AudioBuffer of length duration / rate.
 */
import { wsolaStretch } from "./stretch";
import type { StretchReply } from "./stretch.worker";

export interface StretchResult {
  buffer: AudioBuffer;
  ms: number;
  inWorker: boolean;
}

function makeBuffer(ctx: BaseAudioContext, chs: Float32Array[], sampleRate: number): AudioBuffer {
  const buf = ctx.createBuffer(chs.length, chs[0].length, sampleRate);
  chs.forEach((c, i) => buf.copyToChannel(c as Float32Array<ArrayBuffer>, i));
  return buf;
}

export function stretchAudioBuffer(ctx: BaseAudioContext, src: AudioBuffer, rate: number, onProgress?: (p: number) => void, signal?: { cancelled: boolean }): Promise<StretchResult> {
  const chs: Float32Array[] = [];
  for (let c = 0; c < src.numberOfChannels; c++) chs.push(src.getChannelData(c).slice());
  const sr = src.sampleRate;
  let worker: Worker | null = null;
  try {
    if (typeof Worker !== "undefined") worker = new Worker(new URL("./stretch.worker.ts", import.meta.url), { type: "module" });
  } catch {
    worker = null;
  }
  if (!worker) {
    return new Promise((resolve, reject) => {
      setTimeout(() => {
        try {
          const t0 = performance.now();
          const out = wsolaStretch(chs, sr, rate, { onProgress });
          resolve({ buffer: makeBuffer(ctx, out, sr), ms: performance.now() - t0, inWorker: false });
        } catch (e) {
          reject(e);
        }
      }, 0);
    });
  }
  const w = worker;
  return new Promise((resolve, reject) => {
    const poll = setInterval(() => {
      if (signal?.cancelled) {
        clearInterval(poll);
        w.terminate();
        reject(new Error("cancelled"));
      }
    }, 100);
    const done = () => {
      clearInterval(poll);
      w.terminate();
    };
    w.onmessage = (e: MessageEvent<StretchReply>) => {
      const m = e.data;
      if (m.type === "progress") onProgress?.(m.progress);
      else if (m.type === "done") {
        done();
        resolve({ buffer: makeBuffer(ctx, m.channels, sr), ms: m.ms, inWorker: true });
      } else {
        done();
        reject(new Error(m.message));
      }
    };
    w.onerror = (e) => {
      done();
      reject(new Error(e.message || "stretch worker failed"));
    };
    w.postMessage({ channels: chs, sampleRate: sr, rate }, chs.map((c) => c.buffer));
  });
}
