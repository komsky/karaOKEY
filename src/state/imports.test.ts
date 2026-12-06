import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ImportProgress, ImportRequest } from "../platform/types";

/** A controllable fake analyzer: each startImport waits until the test settles it. */
const h = vi.hoisted(() => {
  type Pending = { req: ImportRequest; jobId: string; onProgress: (p: ImportProgress) => void; resolve: (id: string) => void; reject: (e: Error) => void };
  const state = {
    pending: [] as Pending[],
    cancelled: [] as string[],
    librarySunoIds: [] as string[],
    refreshes: 0,
    n: 0,
  };
  const platform = {
    kind: "web",
    startImport(req: ImportRequest, onProgress: (p: ImportProgress) => void) {
      const jobId = `job-${++state.n}`;
      return new Promise<string>((resolve, reject) => {
        state.pending.push({ req, jobId, onProgress, resolve, reject });
        onProgress({ jobId, stage: "download", progress: 0.1 });
      });
    },
    async cancelImport(jobId: string) {
      state.cancelled.push(jobId);
      const p = state.pending.find((x) => x.jobId === jobId);
      if (p) {
        state.pending.splice(state.pending.indexOf(p), 1);
        p.onProgress({ jobId, stage: "error", progress: 1, message: "cancelled" });
        p.reject(new Error("cancelled"));
      }
      return !!p;
    },
  };
  return { state, platform };
});

vi.mock("../ui/deps", () => ({ platform: h.platform }));
vi.mock("./library", () => ({
  useLibraryStore: {
    getState: () => ({
      songs: h.state.librarySunoIds.map((id, i) => ({ id: `s${i}`, meta: { source: "suno", sunoId: id } })),
      refresh: async () => {
        h.state.refreshes++;
      },
    }),
  },
}));

import { useImports, librarySunoIds, importedSunoIds } from "./imports";

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const song = (n: number) => ({ label: `Song ${n}`, req: { sunoUrl: `https://suno.com/song/${ID(n)}` }, cover: `c${n}.jpg` });
const tick = () => new Promise((r) => setTimeout(r, 0));
const jobs = () => useImports.getState().jobs;
const stages = () => jobs().map((j) => j.stage);

async function finishCurrent(ok = true) {
  await tick();
  const p = h.state.pending.shift()!;
  if (ok) {
    p.onProgress({ jobId: p.jobId, stage: "done", progress: 1, songId: `song-${p.jobId}` });
    p.resolve(`song-${p.jobId}`);
  } else {
    p.onProgress({ jobId: p.jobId, stage: "error", progress: 1, message: "Can't reach Suno" });
    p.reject(new Error("Can't reach Suno"));
  }
  await tick();
  await tick();
}

beforeEach(async () => {
  // drain anything a previous test left running
  while (h.state.pending.length) await finishCurrent(false);
  useImports.setState({ jobs: [], running: false });
  h.state.cancelled = [];
  h.state.librarySunoIds = [];
  h.state.refreshes = 0;
});

describe("import queue", () => {
  it("runs one song at a time, in order", async () => {
    const r = useImports.getState().add([song(1), song(2), song(3)]);
    expect(r).toEqual({ added: 3, inLibrary: 0, queued: 0 });
    await tick();
    expect(stages()).toEqual(["download", "queued", "queued"]);
    expect(jobs()[0]).toMatchObject({ sunoId: ID(1), cover: "c1.jpg", jobId: "job-" + h.state.n });
    expect(h.state.pending).toHaveLength(1);
    await finishCurrent();
    expect(stages()).toEqual(["done", "download", "queued"]);
    await finishCurrent(false);
    await finishCurrent();
    expect(stages()).toEqual(["done", "error", "done"]);
    expect(jobs()[1].message).toBe("Can't reach Suno");
    expect(useImports.getState().running).toBe(false);
    expect(h.state.refreshes).toBe(2);
  });

  it("skips songs already in the library or the queue", async () => {
    h.state.librarySunoIds = [ID(2)];
    expect(librarySunoIds()).toEqual(new Set([ID(2)]));
    const add = useImports.getState().add;
    expect(add([song(1), song(2), song(1)], { skipExisting: true })).toEqual({ added: 1, inLibrary: 1, queued: 1 });
    // without skipExisting a library song is imported again (re-import), the queued one is still skipped
    expect(add([song(1), song(2)])).toEqual({ added: 1, inLibrary: 0, queued: 1 });
    await finishCurrent();
    expect(importedSunoIds(jobs())).toEqual(new Set([ID(1)]));
    // done in this session counts as imported
    expect(add([song(1)])).toEqual({ added: 0, inLibrary: 0, queued: 1 });
    await finishCurrent();
    // songs without a Suno id (local files) are never deduplicated
    expect(add([{ label: "a.mp3", req: { audioPath: "/a.mp3" } }, { label: "a.mp3", req: { audioPath: "/a.mp3" } }]).added).toBe(2);
    await finishCurrent();
    await finishCurrent();
  });

  it("cancels waiting songs at once and asks the analyzer to stop the running one", async () => {
    const s = useImports.getState();
    s.add([song(1), song(2), song(3)]);
    await tick();
    const [a, b] = jobs();
    s.cancel(b.key);
    expect(jobs()[1].stage).toBe("cancelled");
    s.cancel(a.key);
    await tick();
    await tick();
    expect(h.state.cancelled).toEqual([a.jobId]);
    expect(jobs()[0]).toMatchObject({ stage: "cancelled", cancelling: false });
    // the queue moved on to song 3, skipping the cancelled song 2
    expect(stages()).toEqual(["cancelled", "cancelled", "download"]);
    await finishCurrent();
    expect(stages()).toEqual(["cancelled", "cancelled", "done"]);
  });

  it("cancel before the job id is known still stops it", async () => {
    const real = h.platform.startImport;
    let announce: (() => void) | undefined;
    h.platform.startImport = (req, onProgress) =>
      new Promise<string>((resolve, reject) => {
        announce = () => {
          h.state.pending.push({ req, jobId: "late", onProgress, resolve, reject });
          onProgress({ jobId: "late", stage: "download", progress: 0.1 });
        };
      });
    try {
      useImports.getState().add([song(7)]);
      await tick();
      useImports.getState().cancel(jobs()[0].key);
      expect(jobs()[0].cancelling).toBe(true);
      announce!();
      await tick();
      await tick();
      expect(h.state.cancelled).toEqual(["late"]);
      expect(jobs()[0].stage).toBe("cancelled");
    } finally {
      h.platform.startImport = real;
    }
  });

  it("cancelAll, retryFailed, retry with a new request, remove, clearFinished", async () => {
    const s = useImports.getState();
    s.add([song(1), song(2), song(3)]);
    await tick();
    s.cancelAll();
    await tick();
    await tick();
    expect(stages()).toEqual(["cancelled", "cancelled", "cancelled"]);
    expect(useImports.getState().running).toBe(false);

    s.retryFailed();
    await tick();
    expect(stages()).toEqual(["download", "queued", "queued"]);
    await finishCurrent(false);
    await finishCurrent();
    await finishCurrent();
    expect(stages()).toEqual(["error", "done", "done"]);

    const failed = jobs()[0];
    s.retry(failed.key, { ...failed.req, audioPath: "/dl/Song 1.mp3" });
    await tick();
    expect(jobs()[0]).toMatchObject({ stage: "download", req: { audioPath: "/dl/Song 1.mp3" } });
    expect(h.state.pending[0].req.audioPath).toBe("/dl/Song 1.mp3");
    s.retry(jobs()[1].key); // a done job is not retried
    expect(jobs()[1].stage).toBe("done");
    await finishCurrent();

    s.remove(jobs()[2].key);
    expect(jobs()).toHaveLength(2);
    s.add([song(4)]);
    s.clearFinished();
    expect(jobs().map((j) => j.label)).toEqual(["Song 4"]);
    await finishCurrent();
  });
});
