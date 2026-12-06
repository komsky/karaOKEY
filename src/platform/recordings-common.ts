/** Shared naming for performance recordings (desktop files and web records). */
import { safeFolderName } from "./common";

const pad = (n: number, w = 2) => String(n).padStart(w, "0");

/** `2026-12-06_213005` (local time, sortable, filename safe) */
export function recordingStamp(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

/** `<date>-<singer>.webm` (voice) / `<date>-<singer>-mix.webm` (mix) */
export function recordingFileName(ms: number, singer: string, kind: "voice" | "mix", ext: string): string {
  const who = safeFolderName(singer).replace(/\s+/g, " ").slice(0, 40) || "Singer";
  return `${recordingStamp(ms)}-${who}${kind === "mix" ? "-mix" : ""}.${ext.replace(/^\./, "")}`;
}

/** inverse of recordingFileName; null for files that are not ours */
export function parseRecordingName(name: string): { createdAt: number; singer: string; kind: "voice" | "mix"; ext: string } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})_(\d{2})(\d{2})(\d{2})-(.+?)(-mix)?\.(webm|wav|ogg|m4a)$/i.exec(name);
  if (!m) return null;
  const createdAt = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
  return { createdAt, singer: m[7], kind: m[8] ? "mix" : "voice", ext: m[9].toLowerCase() };
}

export function recordingMime(ext: string): string {
  return ext === "wav" ? "audio/wav" : ext === "ogg" ? "audio/ogg" : ext === "m4a" ? "audio/mp4" : "audio/webm";
}
