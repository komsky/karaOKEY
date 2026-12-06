/** Pure helpers for update notifications and the "What's new" screen (unit-tested in logic.test.ts). */
import type { RouteName } from "../../state/router";

/** `[major, minor, patch, pre?]`; null when not a version. */
export function parseVersion(v: string): { nums: [number, number, number]; pre?: string } | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(v.trim());
  if (!m) return null;
  return { nums: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] };
}

/** Semver-ish compare (pre-release below its release); unparsable versions sort first. */
export function compareVersions(a: string, b: string): number {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) return x ? 1 : y ? -1 : 0;
  for (let i = 0; i < 3; i++) if (x.nums[i] !== y.nums[i]) return x.nums[i] - y.nums[i];
  if (x.pre === y.pre) return 0;
  if (!x.pre) return 1;
  if (!y.pre) return -1;
  const ps = x.pre.split(".");
  const qs = y.pre.split(".");
  for (let i = 0; i < Math.min(ps.length, qs.length); i++) {
    const [p, q] = [ps[i], qs[i]];
    const [pn, qn] = [/^\d+$/.test(p), /^\d+$/.test(q)];
    if (pn && qn && Number(p) !== Number(q)) return Number(p) - Number(q);
    if (pn !== qn) return pn ? -1 : 1;
    if (!pn && p !== q) return p < q ? -1 : 1;
  }
  return ps.length - qs.length;
}

/** Marker CI puts after the changelog part of the release body (install instructions follow). */
export const NOTES_END = "<!-- app-notes-end -->";

/** The user-facing part of a release body: before the marker (or a `---` rule), trimmed. */
export function releaseNotesForApp(body: string): string {
  let s = (body ?? "").replace(/\r\n/g, "\n");
  const i = s.indexOf(NOTES_END);
  if (i >= 0) s = s.slice(0, i);
  else {
    const hr = s.search(/^---+\s*$/m);
    if (hr >= 0) s = s.slice(0, hr);
  }
  return s.trim();
}

export interface ChangelogSection {
  version: string;
  items: string[];
}

/** `## 0.1.8` headings with `- bullet` lines (continuation lines are joined). */
export function parseChangelog(md: string): ChangelogSection[] {
  const out: ChangelogSection[] = [];
  let cur: ChangelogSection | null = null;
  for (const raw of (md ?? "").replace(/\r\n/g, "\n").split("\n")) {
    const h = /^##\s+v?(\S+)/.exec(raw);
    if (h) {
      cur = { version: h[1], items: [] };
      out.push(cur);
      continue;
    }
    if (!cur) continue;
    const b = /^\s*[-*]\s+(.*)$/.exec(raw);
    if (b) cur.items.push(b[1].trim());
    else if (raw.trim() && /^\s+\S/.test(raw) && cur.items.length) cur.items[cur.items.length - 1] += " " + raw.trim();
  }
  return out;
}

/** Sections newer than `from` up to and including `to` (newest first). */
export function sectionsBetween(sections: ChangelogSection[], from: string, to: string): ChangelogSection[] {
  return sections.filter((s) => parseVersion(s.version) && compareVersions(s.version, from) > 0 && compareVersions(s.version, to) <= 0);
}

/**
 * On start: "show" What's new when the app was updated since the last run; "remember" the version on a
 * fresh install (nothing to show) or after a downgrade; "none" when nothing changed.
 */
export function whatsNewDecision(lastRun: string | null | undefined, current: string): "show" | "remember" | "none" {
  if (!lastRun) return "remember";
  if (lastRun === current) return "none";
  return compareVersions(current, lastRun) > 0 ? "show" : "remember";
}

/** Screens where an update nudge must never appear: singing, results, editing, the party flow, setup. */
const QUIET: ReadonlySet<RouteName> = new Set<RouteName>(["sing", "results", "editor", "party", "nextUp", "leaderboard", "setup"]);
export function isQuietRoute(name: RouteName): boolean {
  return QUIET.has(name);
}

export function showUpdatePill(o: { available: boolean; version?: string; dismissed?: string | null; route: RouteName }): boolean {
  return !!o.available && !!o.version && o.dismissed !== o.version && !isQuietRoute(o.route);
}

/** 41234567 -> "39.3 MB" */
export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${i === 0 ? v : v.toFixed(1)} ${units[i]}`;
}

/** 0..1, or null when the total is unknown */
export function progressFraction(p: { received: number; total: number } | null | undefined): number | null {
  if (!p || !p.total) return null;
  return Math.max(0, Math.min(1, p.received / p.total));
}

/** Auto-check: first check 5 s after start, then at most once an hour. */
export const FIRST_CHECK_DELAY_MS = 5000;
export const RECHECK_MS = 60 * 60 * 1000;
