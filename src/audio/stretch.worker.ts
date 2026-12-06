/// Web Worker: runs wsolaStretch off the main thread. One job per worker instance.
import { wsolaStretch } from "./stretch";

export interface StretchJob {
  channels: Float32Array[];
  sampleRate: number;
  rate: number;
}
export type StretchReply = { type: "progress"; progress: number } | { type: "done"; channels: Float32Array[]; ms: number } | { type: "error"; message: string };

const scope = self as unknown as { onmessage: ((e: MessageEvent<StretchJob>) => void) | null; postMessage(m: StretchReply, transfer?: Transferable[]): void };

scope.onmessage = (e) => {
  const { channels, sampleRate, rate } = e.data;
  try {
    const t0 = performance.now();
    const out = wsolaStretch(channels, sampleRate, rate, { onProgress: (p) => scope.postMessage({ type: "progress", progress: p }) });
    scope.postMessage({ type: "done", channels: out, ms: performance.now() - t0 }, out.map((c) => c.buffer));
  } catch (err) {
    scope.postMessage({ type: "error", message: String((err as Error)?.message ?? err) });
  }
};
