/**
 * Import queue (zustand, so it keeps running and keeps its list when the user leaves the import screen).
 * One import at a time (the analyzer runs one heavy job at a time anyway); per-song progress, cancel, retry.
 */
import { create } from "zustand";
import type { ImportProgress, ImportRequest } from "../platform/types";
import { sunoId } from "../platform/suno";
import { platform } from "../ui/deps";
import { useLibraryStore } from "./library";
import { toast } from "./toasts";
import { t } from "../i18n";

export interface ImportJob {
  key: string;
  label: string;
  jobId?: string;
  stage: ImportProgress["stage"] | "queued" | "cancelled";
  progress: number;
  message?: string;
  songId?: string;
  /** Suno clip id (from req.sunoUrl), used to skip duplicates */
  sunoId?: string;
  /** cover image URL for the list */
  cover?: string | null;
  /** cancel asked while running; the job turns "cancelled" when the analyzer stops */
  cancelling?: boolean;
  req: ImportRequest;
}

export interface NewImport {
  label: string;
  req: ImportRequest;
  cover?: string | null;
}

export interface AddResult {
  added: number;
  /** already in the library (skipExisting) */
  inLibrary: number;
  /** already waiting / running / imported in this queue */
  queued: number;
}

export const STAGE_LABEL: Record<ImportJob["stage"], string> = {
  get queued() { return t("istage.queued"); },
  get download() { return t("istage.download"); },
  get ingest() { return t("istage.ingest"); },
  get separate() { return t("istage.separate"); },
  get transcribe() { return t("istage.transcribe"); },
  get align() { return t("istage.align"); },
  get syllables() { return t("istage.syllables"); },
  get pitch() { return t("istage.pitch"); },
  get notes() { return t("istage.notes"); },
  get chart() { return t("istage.chart"); },
  get done() { return t("istage.done"); },
  get error() { return t("istage.error"); },
  get cancelled() { return t("istage.cancelled"); },
};

/** Waiting or running (not finished, failed or cancelled). */
export const isActive = (j: ImportJob) => j.stage !== "done" && j.stage !== "error" && j.stage !== "cancelled";
export const isFinished = (j: ImportJob) => !isActive(j);

/** Suno ids of the songs in the library (meta.json `sunoId`). */
export function librarySunoIds(): Set<string> {
  const songs = useLibraryStore.getState().songs ?? [];
  const out = new Set<string>();
  for (const s of songs) if (s.meta?.sunoId) out.add(s.meta.sunoId.toLowerCase());
  return out;
}

/** Suno ids imported in this session (the library may not have refreshed yet). */
export function importedSunoIds(jobs: ImportJob[]): Set<string> {
  return new Set(jobs.filter((j) => j.stage === "done" && j.sunoId).map((j) => j.sunoId!));
}

interface ImportsState {
  jobs: ImportJob[];
  running: boolean;
  /** queue imports; with `skipExisting`, songs already in the library (by Suno id) are left out */
  add(reqs: NewImport[], opts?: { skipExisting?: boolean }): AddResult;
  /** cancel one job: waiting -> cancelled at once; running -> asks the analyzer to stop */
  cancel(key: string): void;
  /** cancel everything waiting or running */
  cancelAll(): void;
  /** put a failed / cancelled job back in the queue (optionally with a changed request, e.g. an attached MP3) */
  retry(key: string, req?: ImportRequest, label?: string): void;
  /** retry every failed and cancelled job */
  retryFailed(): void;
  remove(key: string): void;
  clearFinished(): void;
}

let seq = 1;

export const useImports = create<ImportsState>((set, get) => {
  const patch = (key: string, p: Partial<ImportJob>) => set((s) => ({ jobs: s.jobs.map((j) => (j.key === key ? { ...j, ...p } : j)) }));
  const job = (key: string) => get().jobs.find((j) => j.key === key);

  const askCancel = (jobId: string) => {
    void platform.cancelImport?.(jobId).catch(() => false);
  };

  async function runOne(start: ImportJob) {
    const key = start.key;
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      };
      platform
        .startImport(start.req, (p) => {
          const cur = job(key);
          if (!cur) return finish();
          patch(key, {
            jobId: p.jobId,
            stage: p.stage,
            progress: p.stage === "done" ? 1 : p.progress,
            message: p.message,
            songId: p.songId ?? cur.songId,
          });
          if (p.stage === "done" || p.stage === "error") return finish();
          // cancel was pressed before the job id was known
          if (p.jobId && p.jobId !== cur.jobId && cur.cancelling) askCancel(p.jobId);
        })
        .then(() => {
          // the "done" event normally settles it first; a platform that only resolves is done too
          if (!settled) patch(key, { stage: "done", progress: 1 });
          finish();
        })
        .catch((e) => {
          if (!settled) patch(key, { stage: "error", message: String((e as Error)?.message ?? e) });
          finish();
        });
    });
    const j = job(key);
    if (!j) return;
    if (j.cancelling && j.stage !== "done") {
      patch(key, { stage: "cancelled", cancelling: false, message: undefined });
      return;
    }
    patch(key, { cancelling: false });
    if (j.stage === "done") {
      toast(t("imp.readyToast", { label: j.label }), "ok");
      await useLibraryStore.getState().refresh?.();
    } else if (j.stage === "error") {
      toast(t("imp.failedToast", { label: j.label }), "error", 6000);
    }
  }

  async function pump() {
    if (get().running) return;
    set({ running: true });
    try {
      for (;;) {
        const next = get().jobs.find((j) => j.stage === "queued");
        if (!next) break;
        patch(next.key, { stage: "ingest", progress: 0.01, message: undefined, cancelling: false });
        try {
          await runOne(next);
        } catch (e) {
          console.error("[imports] job failed", e);
        }
      }
    } finally {
      set({ running: false });
    }
  }

  return {
    jobs: [],
    running: false,
    add(reqs, opts) {
      const res: AddResult = { added: 0, inLibrary: 0, queued: 0 };
      const lib = opts?.skipExisting ? librarySunoIds() : new Set<string>();
      const jobsNow = get().jobs;
      const taken = new Set(jobsNow.filter((j) => j.sunoId && (isActive(j) || j.stage === "done")).map((j) => j.sunoId!));
      const jobs: ImportJob[] = [];
      for (const { label, req, cover } of reqs) {
        const id = req.sunoUrl ? sunoId(req.sunoUrl) : undefined;
        if (id && lib.has(id)) {
          res.inLibrary++;
          continue;
        }
        if (id && taken.has(id)) {
          res.queued++;
          continue;
        }
        if (id) taken.add(id);
        jobs.push({ key: `imp-${seq++}`, label, req, cover, sunoId: id, stage: "queued", progress: 0 });
      }
      res.added = jobs.length;
      if (jobs.length) {
        set((s) => ({ jobs: [...s.jobs, ...jobs] }));
        void pump();
      }
      return res;
    },
    cancel(key) {
      const j = job(key);
      if (!j || !isActive(j)) return;
      if (j.stage === "queued") return patch(key, { stage: "cancelled", progress: 0 });
      patch(key, { cancelling: true });
      if (j.jobId) askCancel(j.jobId);
    },
    cancelAll() {
      for (const j of get().jobs.filter((x) => x.stage === "queued")) patch(j.key, { stage: "cancelled", progress: 0 });
      for (const j of get().jobs.filter(isActive)) get().cancel(j.key);
    },
    retry(key, req, label) {
      const j = job(key);
      if (!j || (j.stage !== "error" && j.stage !== "cancelled")) return;
      patch(key, {
        stage: "queued",
        progress: 0,
        message: undefined,
        jobId: undefined,
        cancelling: false,
        ...(req ? { req } : {}),
        ...(label ? { label } : {}),
      });
      void pump();
    },
    retryFailed() {
      set((s) => ({
        jobs: s.jobs.map((j) =>
          j.stage === "error" || j.stage === "cancelled" ? { ...j, stage: "queued", progress: 0, message: undefined, jobId: undefined, cancelling: false } : j,
        ),
      }));
      void pump();
    },
    remove(key) {
      const j = job(key);
      if (!j) return;
      if (isActive(j) && j.stage !== "queued") return get().cancel(key);
      set((s) => ({ jobs: s.jobs.filter((x) => x.key !== key) }));
    },
    clearFinished: () => set((s) => ({ jobs: s.jobs.filter(isActive) })),
  };
});
