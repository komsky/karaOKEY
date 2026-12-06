/**
 * Browser build: no analyzer, so Suno lookups and imports only answer from a test mock
 * (`window.__KARAOKEY_SUNO_MOCK__`, set by Playwright before the app loads, like the updates mock). Without it the
 * web platform has no `sunoInfo` / `sunoResolve` / `cancelImport` and `startImport` says the desktop app is needed.
 */
import { classifySunoLink } from "./suno";
import type { ImportProgress, ImportRequest, SunoClipInfo, SunoCollectionInfo } from "./types";

export interface WebSunoMock {
  /** clip metadata by song id */
  clips?: Record<string, SunoClipInfo>;
  /** playlists by uuid, profiles by handle */
  collections?: Record<string, Omit<SunoCollectionInfo, "url">>;
  /** lookup latency, ms (default 150) */
  delayMs?: number;
  /** simulated import length per song, ms (default 900) */
  importMs?: number;
  /** song ids whose simulated import fails */
  failIds?: string[];
}

declare global {
  interface Window {
    __KARAOKEY_SUNO_MOCK__?: WebSunoMock;
    /** every sunoUrl the mock started importing, in order (tests assert on it) */
    __KARAOKEY_SUNO_IMPORTS__?: string[];
  }
}

export const webSunoMock = (): WebSunoMock | undefined => (typeof window !== "undefined" ? window.__KARAOKEY_SUNO_MOCK__ : undefined);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const cancelled = new Set<string>();
const running = new Set<string>();
let seq = 1;

export async function mockSunoInfo(urls: string[]): Promise<SunoClipInfo[]> {
  const m = webSunoMock() ?? {};
  await sleep(m.delayMs ?? 150);
  return urls.map((url) => {
    const l = classifySunoLink(url);
    if (!l || l.kind !== "song") return { url, error: "not a Suno song link", code: "suno-bad-link" };
    const c = m.clips?.[l.id];
    return c ? { ...c, url, id: l.id } : { url, id: l.id, error: "Suno has no song at this link", code: "suno" };
  });
}

export async function mockSunoResolve(urls: string[]): Promise<SunoCollectionInfo[]> {
  const m = webSunoMock() ?? {};
  await sleep(m.delayMs ?? 150);
  return urls.map((url) => {
    const l = classifySunoLink(url);
    if (!l || l.kind === "song") return { url, clips: [], error: "not a Suno playlist or profile link", code: "suno-bad-link" };
    const c = m.collections?.[l.id];
    if (!c) return { url, kind: l.kind, id: l.id, clips: [], error: `Suno has no ${l.kind} at this link`, code: "suno" };
    return { ...c, url, kind: l.kind, id: l.id, clips: c.clips.map((x) => ({ ...x })) };
  });
}

/** Walks the import stages on a timer; honours cancelMockImport and `failIds`. */
export async function mockStartImport(req: ImportRequest, onProgress: (p: ImportProgress) => void): Promise<string> {
  const m = webSunoMock() ?? {};
  const jobId = `mock-${seq++}`;
  const id = classifySunoLink(req.sunoUrl ?? "")?.id ?? req.sunoUrl ?? jobId;
  (window.__KARAOKEY_SUNO_IMPORTS__ ??= []).push(req.sunoUrl ?? "");
  const stages: ImportProgress["stage"][] = ["download", "separate", "align", "syllables", "pitch", "notes", "chart"];
  const step = (m.importMs ?? 900) / stages.length;
  running.add(jobId);
  try {
    for (let i = 0; i < stages.length; i++) {
      onProgress({ jobId, stage: stages[i], progress: i / stages.length });
      await sleep(step);
      if (cancelled.has(jobId)) {
        onProgress({ jobId, stage: "error", progress: 1, message: "Import cancelled" });
        throw new Error("Import cancelled");
      }
      if (i === 2 && m.failIds?.includes(id)) {
        const message = "Can't reach Suno (no connection). Check the internet connection or firewall and try again.";
        onProgress({ jobId, stage: "error", progress: 1, message });
        throw new Error(message);
      }
    }
    const songId = `mock-${id}`;
    onProgress({ jobId, stage: "done", progress: 1, songId });
    return songId;
  } finally {
    running.delete(jobId);
    cancelled.delete(jobId);
  }
}

export async function cancelMockImport(jobId: string): Promise<boolean> {
  if (!running.has(jobId)) return false;
  cancelled.add(jobId);
  return true;
}
