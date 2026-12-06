/**
 * End-of-night awards as pure functions over the night's history (no React, no stores).
 * Unit-tested in awards.test.ts.
 */
import type { Song } from "../chart/types";

export type AwardId = "brave" | "improved" | "golden" | "duet" | "crowd" | "mvp";

/** Show order: warm-up awards first, MVP last. */
export const AWARD_ORDER: AwardId[] = ["brave", "improved", "golden", "duet", "crowd", "mvp"];

export const AWARD_COLOR: Record<AwardId, string> = {
  brave: "#FF8A3D",
  improved: "#7CF0A9",
  golden: "#FFC53D",
  duet: "#FF3D8B",
  crowd: "#3DE0FF",
  mvp: "#FFC53D",
};

export interface AwardPerf {
  playerId: string;
  name: string;
  color: string;
  total: number;
  golden?: { hit: number; total: number };
}
export interface AwardItem {
  title: string;
  sing?: "solo" | "duel" | "duet";
  perfs: AwardPerf[];
  /** songHardness() of the song */
  hardness?: number;
  /** guest reactions sent from phones while it was sung */
  reactions?: number;
}

export interface Winner {
  playerId: string;
  name: string;
  color: string;
}
export interface Award {
  id: AwardId;
  winners: Winner[];
  /** the number behind it: points, improvement, golden %, reactions, hardness */
  value: number;
  /** song it was won with, when there is one */
  song?: string;
}

/**
 * How hard a song is to sing, roughly 0..100: notes per second while singing plus pitch range
 * (semitones between the 5th and 95th percentile) plus a nudge for fast lines.
 */
export function songHardness(song: Song): number {
  const notes = song.tracks.flatMap((t) => t.lines.flatMap((l) => l.notes)).filter((n) => n.kind !== "freestyle");
  if (!notes.length) return 0;
  const sung = song.tracks.reduce((s, t) => s + t.lines.reduce((a, l) => a + Math.max(0.1, l.end - l.start), 0), 0) / Math.max(1, song.tracks.length);
  const density = notes.length / Math.max(1, song.tracks.length) / Math.max(1, sung);
  const pitches = notes.map((n) => n.pitch).sort((a, b) => a - b);
  const q = (p: number) => pitches[Math.min(pitches.length - 1, Math.max(0, Math.round(p * (pitches.length - 1))))];
  const range = q(0.95) - q(0.05);
  const short = notes.filter((n) => n.duration < 0.18).length / notes.length;
  return Math.round(Math.min(100, density * 12 + range * 2 + short * 20));
}

const who = (p: AwardPerf): Winner => ({ playerId: p.playerId, name: p.name, color: p.color });

/** The night's awards in show order; awards nobody earned are left out. */
export function computeAwards(history: AwardItem[]): Award[] {
  const out: Award[] = [];
  if (!history.length) return out;
  const people = new Map<string, { w: Winner; total: number; scores: number[]; gHit: number; gAll: number; crowd: number }>();
  for (const h of history)
    for (const p of h.perfs) {
      const r = people.get(p.playerId) ?? { w: who(p), total: 0, scores: [], gHit: 0, gAll: 0, crowd: 0 };
      r.w = who(p);
      r.total += p.total;
      r.scores.push(p.total);
      if (p.golden) {
        r.gHit += p.golden.hit;
        r.gAll += p.golden.total;
      }
      r.crowd += h.reactions ?? 0;
      people.set(p.playerId, r);
    }
  const rows = [...people.values()];

  // bravest song choice: the hardest song anybody attempted (all its singers share it)
  const brave = history.filter((h) => (h.hardness ?? 0) > 0 && h.perfs.length).sort((a, b) => (b.hardness ?? 0) - (a.hardness ?? 0))[0];
  if (brave) out.push({ id: "brave", winners: dedupe(brave.perfs.map(who)), value: brave.hardness ?? 0, song: brave.title });

  // most improved: biggest jump from a singer's first song to their best later one
  let imp: Award | undefined;
  for (const r of rows) {
    if (r.scores.length < 2) continue;
    const gain = Math.max(...r.scores.slice(1)) - r.scores[0];
    if (gain > 0 && (!imp || gain > imp.value)) imp = { id: "improved", winners: [r.w], value: gain };
  }
  if (imp) out.push(imp);

  // golden voice: best share of golden notes hit over the night (ties: more golden notes hit)
  const gold = rows.filter((r) => r.gAll > 0 && r.gHit > 0).sort((a, b) => b.gHit / b.gAll - a.gHit / a.gAll || b.gHit - a.gHit)[0];
  if (gold) out.push({ id: "golden", winners: [gold.w], value: Math.round((gold.gHit / gold.gAll) * 100) });

  // best duet: highest combined score on a duet song
  const duet = history.filter((h) => h.sing === "duet" && h.perfs.length >= 2).sort((a, b) => sum(b.perfs) - sum(a.perfs))[0];
  if (duet) out.push({ id: "duet", winners: dedupe(duet.perfs.map(who)), value: sum(duet.perfs), song: duet.title });

  // crowd favourite: most guest reactions while they sang
  const crowd = rows.filter((r) => r.crowd > 0).sort((a, b) => b.crowd - a.crowd)[0];
  if (crowd) out.push({ id: "crowd", winners: [crowd.w], value: crowd.crowd });

  // MVP: most points tonight
  const mvp = rows.slice().sort((a, b) => b.total - a.total)[0];
  if (mvp) out.push({ id: "mvp", winners: [mvp.w], value: mvp.total });
  return out;
}

function sum(ps: AwardPerf[]) {
  return ps.reduce((s, p) => s + p.total, 0);
}
function dedupe(ws: Winner[]) {
  return ws.filter((w, i) => ws.findIndex((x) => x.playerId === w.playerId) === i);
}
