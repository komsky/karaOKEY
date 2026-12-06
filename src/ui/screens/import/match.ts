/**
 * Pair downloaded audio files with Suno links. Suno's Download button saves "<Song title>.mp3" (Windows adds
 * " (1)" for duplicates), and the MP3 carries an ID3 title, so a fuzzy title match plus the duration is enough.
 */

export interface LinkCandidate {
  key: string;
  id?: string;
  title?: string;
  durationSec?: number | null;
}

export interface FileCandidate {
  key: string;
  /** file name without folder (extension allowed) */
  name: string;
  /** ID3 title */
  title?: string;
  durationSec?: number | null;
}

export type MatchReason = "id" | "title" | "title+duration" | "duration" | "only";

export interface Match {
  fileKey: string;
  score: number;
  reason: MatchReason;
  /** |file - Suno| seconds when both are known */
  durationDiff?: number;
}

const COPY_SUFFIX = /\s*[([]\d{1,3}[)\]]\s*$/; // "Song (1)", "Song [2]"

export function normTitle(s: string): string {
  return s
    .replace(/\.(mp3|wav|flac|ogg|m4a|opus|aac)$/i, "")
    .replace(/_paid(_wm)?$/i, "")
    .replace(COPY_SUFFIX, "")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/ł/g, "l")
    .replace(/Ł/g, "L")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function bigrams(s: string): Map<string, number> {
  const m = new Map<string, number>();
  const t = ` ${s} `;
  for (let i = 0; i < t.length - 1; i++) {
    const g = t.slice(i, i + 2);
    m.set(g, (m.get(g) ?? 0) + 1);
  }
  return m;
}

/** 0..1 similarity of two titles (Dice coefficient on character bigrams of the normalised titles). */
export function titleSimilarity(a: string, b: string): number {
  const x = normTitle(a);
  const y = normTitle(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  // a file named after the title but with extra words ("Artist - Title") still counts as strong
  const containment = x.length >= 4 && y.length >= 4 && (x.includes(y) || y.includes(x)) ? 0.88 : 0;
  const A = bigrams(x);
  const B = bigrams(y);
  let inter = 0;
  let total = 0;
  for (const [g, n] of A) {
    inter += Math.min(n, B.get(g) ?? 0);
    total += n;
  }
  for (const n of B.values()) total += n;
  return Math.max(containment, total ? (2 * inter) / total : 0);
}

const known = (d: number | null | undefined): d is number => typeof d === "number" && Number.isFinite(d) && d > 0;

export function scorePair(link: LinkCandidate, file: FileCandidate): Match | null {
  const fileKey = file.key;
  if (link.id && file.name.toLowerCase().includes(link.id.toLowerCase())) return { fileKey, score: 1, reason: "id" };
  const diff = known(link.durationSec) && known(file.durationSec) ? Math.abs(link.durationSec - file.durationSec) : undefined;
  const sim = link.title ? Math.max(titleSimilarity(link.title, file.name), file.title ? titleSimilarity(link.title, file.title) : 0) : 0;
  let score = sim;
  let reason: MatchReason = "title";
  if (diff !== undefined) {
    if (diff <= 1.5) {
      score = Math.min(1, sim + 0.25);
      reason = sim >= 0.5 ? "title+duration" : "duration";
      if (!link.title) score = 0.6; // no title known: an exact length still pairs them
    } else if (diff > 6) score *= 0.5;
  }
  if (score < 0.55) return null;
  return { fileKey, score, reason, durationDiff: diff };
}

/**
 * Greedy best-first assignment: every link gets at most one file and vice versa.
 * A single link with a single file pairs even without any title evidence (reason "only"),
 * unless their durations clearly disagree.
 */
export function matchFiles(links: LinkCandidate[], files: FileCandidate[]): Map<string, Match> {
  const out = new Map<string, Match>();
  const pairs: { link: string; m: Match }[] = [];
  for (const l of links) for (const f of files) {
    const m = scorePair(l, f);
    if (m) pairs.push({ link: l.key, m });
  }
  pairs.sort((a, b) => b.m.score - a.m.score);
  const usedFiles = new Set<string>();
  for (const { link, m } of pairs) {
    if (out.has(link) || usedFiles.has(m.fileKey)) continue;
    out.set(link, m);
    usedFiles.add(m.fileKey);
  }
  if (links.length === 1 && files.length === 1 && !out.size) {
    const l = links[0];
    const f = files[0];
    const diff = known(l.durationSec) && known(f.durationSec) ? Math.abs(l.durationSec - f.durationSec) : undefined;
    if (diff === undefined || diff <= 6) out.set(l.key, { fileKey: f.key, score: 0.5, reason: "only", durationDiff: diff });
  }
  return out;
}

export function fmtDuration(sec: number | null | undefined): string {
  if (!known(sec)) return "";
  const s = Math.round(sec);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}
