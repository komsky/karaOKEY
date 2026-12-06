/** Web Worker: computes the editor spectrogram off the main thread (see spectrogram.ts). */
import { computeSpectrogram } from "./spectrogram";

interface Req {
  id: number;
  samples: Float32Array;
  sampleRate: number;
  hop: number;
}

const ctx = self as unknown as { onmessage: ((e: MessageEvent<Req>) => void) | null; postMessage(m: unknown, t?: Transferable[]): void };

ctx.onmessage = (e) => {
  const { id, samples, sampleRate, hop } = e.data;
  try {
    const t0 = performance.now();
    const spec = computeSpectrogram(samples, sampleRate, hop, (_a, b) =>
      ctx.postMessage({ id, progress: b / Math.ceil(samples.length / sampleRate / hop) }),
    );
    ctx.postMessage({ id, spec, ms: performance.now() - t0 }, [spec.data.buffer]);
  } catch (err) {
    ctx.postMessage({ id, error: String(err) });
  }
};
