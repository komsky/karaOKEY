import { create } from "zustand";
import type { ImportProgress, ImportRequest } from "../platform/types";
import { platform } from "../ui/deps";
import { useLibraryStore } from "./library";
import { toast } from "./toasts";
import { t } from "../i18n";

export interface ImportJob {
  key: string;
  label: string;
  jobId?: string;
  stage: ImportProgress["stage"] | "queued";
  progress: number;
  message?: string;
  songId?: string;
  req: ImportRequest;
}

export const STAGE_LABEL: Record<ImportJob["stage"], string> = {
  get queued() { return t("istage.queued"); },
  get download() { return t("istage.download"); },
  get ingest() { return t("istage.ingest"); },
  get separate() { return t("istage.separate"); },
  get align() { return t("istage.align"); },
  get syllables() { return t("istage.syllables"); },
  get pitch() { return t("istage.pitch"); },
  get notes() { return t("istage.notes"); },
  get chart() { return t("istage.chart"); },
  get done() { return t("istage.done"); },
  get error() { return t("istage.error"); },
};

interface ImportsState {
  jobs: ImportJob[];
  running: boolean;
  add(reqs: { label: string; req: ImportRequest }[]): void;
  clearFinished(): void;
}

let seq = 1;

export const useImports = create<ImportsState>((set, get) => {
  const patch = (key: string, p: Partial<ImportJob>) => set((s) => ({ jobs: s.jobs.map((j) => (j.key === key ? { ...j, ...p } : j)) }));

  async function runOne(job: ImportJob) {
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      };
      platform
        .startImport(job.req, (p) => {
          patch(job.key, {
            jobId: p.jobId,
            stage: p.stage,
            progress: p.stage === "done" ? 1 : p.progress,
            message: p.message,
            songId: p.songId ?? get().jobs.find((j) => j.key === job.key)?.songId,
          });
          if (p.stage === "done" || p.stage === "error") finish();
        })
        .then((jobId) => patch(job.key, { jobId }))
        .catch((e) => {
          patch(job.key, { stage: "error", message: String((e as Error)?.message ?? e) });
          finish();
        });
    });
    const j = get().jobs.find((x) => x.key === job.key);
    if (j?.stage === "done") {
      toast(t("imp.readyToast", { label: j.label }), "ok");
      await useLibraryStore.getState().refresh();
    } else if (j?.stage === "error") {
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
        patch(next.key, { stage: "ingest", progress: 0.01 });
        await runOne(next);
      }
    } finally {
      set({ running: false });
    }
  }

  return {
    jobs: [],
    running: false,
    add(reqs) {
      const jobs = reqs.map(({ label, req }) => ({ key: `imp-${seq++}`, label, req, stage: "queued" as const, progress: 0 }));
      set((s) => ({ jobs: [...s.jobs, ...jobs] }));
      void pump();
    },
    clearFinished: () => set((s) => ({ jobs: s.jobs.filter((j) => j.stage !== "done" && j.stage !== "error") })),
  };
});
