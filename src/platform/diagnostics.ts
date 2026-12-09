/**
 * Desktop diagnostics + model management (optional extras, not part of the Platform contract).
 * Backed by Tauri commands `diagnostics_report`, `analyzer_self_test` and the analyzer methods `models`,
 * `download_models`, `cancel` (see src-tauri/COMMANDS.md). In the browser build every call degrades gracefully:
 * `available` is false, the report is built from what the page knows.
 */
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

/** web.ts keeps settings as `localStorage["karaokey.<key>"]` */
const WEB_SETTINGS_PREFIX = "karaokey.";

export const diagnosticsAvailable: boolean = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

/* ------------------------------------------------------------------ types */

export interface ModelInfo {
  name: string;
  task: "pitch" | "separation" | "align" | string;
  sizeMb: number;
  sizeBytes?: number;
  required?: boolean;
  /** the Python extra that runs this model is installed */
  available: boolean;
  installed: boolean;
  /** bytes of an interrupted download that will be resumed */
  partialBytes?: number;
  error?: string;
  errorCode?: string;
  errorUrl?: string;
  /** not part of "Download all": a Settings choice, downloaded on first use or from its own button */
  optional?: boolean;
}

export interface ModelsList {
  models: ModelInfo[];
  dir: string;
  errors?: Record<string, string>;
  unavailable?: string[];
}

/** One `download_models` progress event (analyzer models.py). */
export interface DownloadProgress {
  jobId: string;
  stage: string;
  /** 0..1 over all requested models */
  progress: number;
  message?: string;
  model?: string;
  file?: string;
  modelBytes?: number;
  modelTotal?: number;
  /** bytes per second */
  speed?: number;
  /** seconds left for the current model */
  eta?: number | null;
  index?: number;
  count?: number;
}

export interface SelfTestStep {
  name: string;
  label: string;
  ok: boolean;
  ms: number;
  detail?: string;
  skipped?: boolean;
}

export interface SelfTestReport {
  ok: boolean;
  totalMs?: number;
  steps: SelfTestStep[];
  at?: string;
}

/** Supervisor events about running jobs: no progress for 5 min, or moving again. */
export type AnalyzerHealthEvent =
  | { event: "stuck"; jobId: string; method?: string; stage: string; idleSec: number; message: string }
  | { event: "resumed"; jobId: string; stage: string };

/** What the UI adds to the report (the Rust side adds app / analyzer / settings / log). */
export interface ClientInfo {
  userAgent?: string;
  mics?: string[] | string;
  library?: Record<string, unknown>;
  importErrors?: { label: string; stage?: string; message?: string }[];
  extra?: Record<string, unknown>;
}

/* ------------------------------------------------------------------ pure helpers (tested) */

export function fmtBytes(n: number | undefined | null): string {
  if (!n || n < 0) return "0 MB";
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)} GB`;
  if (n >= 10e6) return `${Math.round(n / 1e6)} MB`;
  return `${(n / 1e6).toFixed(1)} MB`;
}

export function fmtSpeed(bps: number | undefined | null): string {
  if (!bps || bps <= 0) return "";
  return bps >= 1e6 ? `${(bps / 1e6).toFixed(1)} MB/s` : `${Math.round(bps / 1e3)} kB/s`;
}

export function fmtEta(sec: number | undefined | null): string {
  if (sec == null || !isFinite(sec) || sec <= 0) return "";
  if (sec < 90) return `${Math.round(sec)} s left`;
  if (sec < 5400) return `${Math.round(sec / 60)} min left`;
  return `${(sec / 3600).toFixed(1)} h left`;
}

export function fmtMs(ms: number): string {
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
}

/** Totals for the Models card header and the "Download all" button. */
export function summarizeModels(models: ModelInfo[]): { missing: ModelInfo[]; missingBytes: number; installed: number; total: number } {
  // optional models (Settings choices, fetched on first use) count only once they are installed
  const usable = models.filter((m) => m.available && (!m.optional || m.installed));
  const missing = usable.filter((m) => !m.installed && !m.optional);
  const missingBytes = missing.reduce((a, m) => a + Math.max(0, (m.sizeBytes ?? m.sizeMb * 1e6) - (m.partialBytes ?? 0)), 0);
  return { missing, missingBytes, installed: usable.filter((m) => m.installed).length, total: usable.length };
}

/** Per-model download state, folded from progress events. */
export interface ModelDownloadState {
  model: string;
  bytes: number;
  total: number;
  speed: number;
  eta: number | null;
  message?: string;
}

export function reduceDownload(
  state: Record<string, ModelDownloadState>,
  ev: DownloadProgress,
): Record<string, ModelDownloadState> {
  if (!ev.model) return state;
  const prev = state[ev.model];
  const next: ModelDownloadState = {
    model: ev.model,
    bytes: ev.modelBytes ?? prev?.bytes ?? 0,
    total: ev.modelTotal ?? prev?.total ?? 0,
    speed: ev.speed ?? prev?.speed ?? 0,
    eta: ev.eta === undefined ? (prev?.eta ?? null) : ev.eta,
    message: ev.message ?? prev?.message,
  };
  return { ...state, [ev.model]: next };
}

/** Network failures get a plain-language hint (the analyzer names the URL that failed). */
export function explainModelError(m: Pick<ModelInfo, "error" | "errorCode" | "errorUrl">): string | undefined {
  if (!m.error) return undefined;
  if (m.errorCode === "network") {
    let host = "";
    try {
      host = m.errorUrl ? new URL(m.errorUrl).host : "";
    } catch {
      host = "";
    }
    return `Can't reach ${host || "the download server"}. Check the internet connection; a proxy or firewall must allow ${
      host || "huggingface.co and github.com"
    }. The download resumes where it stopped.`;
  }
  if (m.errorCode === "checksum") return "The downloaded file was damaged (checksum mismatch). Retry to download it again.";
  return undefined;
}

const SECRET_KEY = /token|cookie|secret|passw|authoriz|session|signature|credential|api[_-]?key|private[_-]?key/i;
const SECRET_TEXT: [RegExp, string][] = [
  [/eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*/g, "[redacted-token]"],
  [/(bearer\s+)[^\s"',;}\]]+/gi, "$1[redacted]"],
  [/(__session[\w-]*|__client[\w-]*|__refresh[\w-]*)=([^;\s"'&]+)/g, "$1=[redacted]"],
  [/((?:x-amz-)?(?:signature|credential|security-token)|token|sig|password|api[_-]?key)=([^&\s"']+)/gi, "$1=[redacted]"],
];

/** Client-side redaction (the Rust report redacts again; this keeps the browser fallback clean too). */
export function redactText(s: string, secrets: string[] = []): string {
  let out = s;
  for (const sec of secrets.filter((x) => x && x.trim().length >= 8).sort((a, b) => b.length - a.length)) out = out.split(sec.trim()).join("[redacted]");
  for (const [re, rep] of SECRET_TEXT) out = out.replace(re, rep);
  return out;
}

export function redactValue<T>(v: T, secrets: string[] = []): T {
  if (Array.isArray(v)) return v.map((x) => redactValue(x, secrets)) as T;
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>))
      out[k] = SECRET_KEY.test(k) && x !== "" && x != null && x !== false ? "[redacted]" : redactValue(x, secrets);
    return out as T;
  }
  return (typeof v === "string" ? redactText(v, secrets) : v) as T;
}

/** Browser build: a report from what the page knows (no analyzer). */
export function buildClientReport(client: ClientInfo, settings: Record<string, unknown> = {}): string {
  const secrets = Object.entries(settings)
    .filter(([k, v]) => SECRET_KEY.test(k) && typeof v === "string")
    .map(([, v]) => String(v));
  const lines = [
    "KaraOKEY diagnostics report (browser build: no AI analyzer)",
    `Generated: ${new Date().toISOString()}`,
    `User agent: ${client.userAgent ?? (typeof navigator !== "undefined" ? navigator.userAgent : "")}`,
    "",
    "== Settings (secrets removed) ==",
    JSON.stringify(redactValue(settings, secrets), null, 2),
  ];
  if (client.mics) lines.push("", "== Microphones ==", Array.isArray(client.mics) ? client.mics.join("\n") : client.mics);
  if (client.library) lines.push("", "== Library ==", JSON.stringify(client.library, null, 2));
  if (client.importErrors?.length) lines.push("", "== Recent import errors ==", JSON.stringify(redactValue(client.importErrors, secrets), null, 2));
  return redactText(lines.join("\n"), secrets);
}

/* ------------------------------------------------------------------ desktop calls */

function newJobId(prefix: string): string {
  const r = typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `${prefix}-${r}`;
}

export async function listModels(): Promise<ModelsList> {
  return invoke<ModelsList>("analyzer_call", { method: "models", params: {} });
}

/** Download models (all missing ones when `names` is empty). Resolves with the refreshed list + per-model errors. */
export async function downloadModels(
  names: string[] | undefined,
  onProgress: (p: DownloadProgress) => void,
  jobRef?: { jobId?: string },
): Promise<ModelsList> {
  const jobId = newJobId("models");
  if (jobRef) jobRef.jobId = jobId;
  const un = await listen<DownloadProgress>("analyzer-event", (e) => {
    if (e.payload?.jobId === jobId) onProgress(e.payload);
  });
  try {
    return await invoke<ModelsList>("analyzer_call", { method: "download_models", params: names?.length ? { jobId, names } : { jobId } });
  } finally {
    un();
  }
}

/** Cancel an import / download / self-test by job id (partial model downloads resume next time). */
export async function cancelJob(jobId: string): Promise<boolean> {
  try {
    const r = await invoke<{ ok: boolean }>("analyzer_call", { method: "cancel", params: { jobId } });
    return !!r?.ok;
  } catch {
    return false;
  }
}

export async function runSelfTest(onProgress?: (message: string) => void): Promise<SelfTestReport> {
  if (!diagnosticsAvailable)
    return { ok: false, steps: [{ name: "desktop", label: "Desktop app", ok: false, ms: 0, detail: "The self-test runs in the desktop app (it needs the AI analyzer)." }] };
  const jobId = newJobId("self-test");
  const un = await listen<{ jobId?: string; message?: string }>("analyzer-event", (e) => {
    if (e.payload?.jobId === jobId && e.payload.message) onProgress?.(e.payload.message);
  });
  try {
    return await invoke<SelfTestReport>("analyzer_self_test", { jobId });
  } finally {
    un();
  }
}

export async function diagnosticsReport(client: ClientInfo, save = false): Promise<{ text: string; path?: string }> {
  if (!diagnosticsAvailable) {
    const settings: Record<string, unknown> = {};
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (!k?.startsWith(WEB_SETTINGS_PREFIX)) continue;
        try {
          settings[k.slice(WEB_SETTINGS_PREFIX.length)] = JSON.parse(localStorage.getItem(k) ?? "null");
        } catch {
          settings[k.slice(WEB_SETTINGS_PREFIX.length)] = localStorage.getItem(k);
        }
      }
    } catch {
      /* storage blocked */
    }
    return { text: buildClientReport(client, settings) };
  }
  return invoke<{ text: string; path?: string }>("diagnostics_report", { client, save });
}

/** Subscribe to stuck / resumed events of running analyzer jobs. */
export function onAnalyzerHealth(handler: (e: AnalyzerHealthEvent) => void): () => void {
  if (!diagnosticsAvailable) return () => {};
  let un: (() => void) | undefined;
  let stopped = false;
  listen<Record<string, unknown>>("analyzer-event", (e) => {
    const ev = e.payload;
    if (ev && (ev.event === "stuck" || ev.event === "resumed")) handler(ev as unknown as AnalyzerHealthEvent);
  })
    .then((u) => (stopped ? u() : (un = u)))
    .catch(() => undefined);
  return () => {
    stopped = true;
    un?.();
  };
}

/** Copy text to the clipboard (async API, then a textarea fallback for older WebViews). */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }
}
