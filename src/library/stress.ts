/**
 * Dev / test aid: `?stress=500` in web mode makes the library list 500 virtual songs that reuse the
 * bundled fixture charts and audio. Each virtual song gets its own title/artist/language/import date
 * and its chart is re-parsed (realistic listSongs cost). About a third keep the fixture cover; the rest
 * have none (generated covers). File access for virtual ids is redirected to the source fixture by
 * wrapping `platform.fileUrl / readFile / getSong` while stress mode is on.
 */
import type { SongEntry } from "../chart/types";
import { parseUltraStar, writeUltraStar } from "../chart";
import type { Platform } from "../platform/types";

const PREFIX = "stress-";
const MAX = 5000;

const WORDS_EN = ["Neon", "Midnight", "Velvet", "Electric", "Paper", "Golden", "Summer", "Broken", "Silver", "Crystal", "Wild", "Lonely", "Disco", "Satellite", "Ocean", "Thunder", "Sugar", "Rocket", "Shadow", "Echo"];
const NOUNS_EN = ["Hearts", "Lights", "Highway", "Dreams", "Kettle", "Lanterns", "Rain", "Fire", "Waves", "City", "Moon", "Radio", "Heaven", "Mirror", "Love", "Skyline"];
const WORDS_PL = ["Mała", "Złota", "Ciepła", "Nocna", "Srebrna", "Dzika", "Biała", "Letnia", "Cicha", "Szalona"];
const NOUNS_PL = ["Chmurka", "Rzeka", "Gwiazda", "Burza", "Droga", "Miłość", "Fala", "Noc", "Jesień", "Piosenka"];
const ARTISTS = ["The Fixtures", "Neon Kettle Club", "Two Lanterns", "Rocket Crew", "Mała Orkiestra", "Velvet Static", "Echo Park", "Zespół Burza", "Paper Moons", "DJ Satellite", "Golden Hour", "Kasia i Przyjaciele", "Silver Line", "Wild Ocean", "Sugar Radio"];

/** Requested stress size from the URL (`?stress` alone = 500), or 0. */
export function stressCount(search = typeof location !== "undefined" ? location.search : ""): number {
  const m = /[?&]stress(?:=(\d+))?(?:&|$)/.exec(search);
  if (!m) return 0;
  const n = m[1] ? Number(m[1]) : 500;
  return Math.max(0, Math.min(MAX, Number.isFinite(n) ? n : 0));
}

const isStressId = (id: string) => id.startsWith(PREFIX);

/** id -> source fixture entry */
const source = new Map<string, SongEntry>();

function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 4294967296;
  };
}
const pick = <T,>(r: () => number, a: T[]) => a[Math.floor(r() * a.length)]!;

/** Build `n` virtual songs from the real (fixture) entries. Pure apart from the id->source map. */
export function makeStressSongs(base: SongEntry[], n: number): SongEntry[] {
  if (!base.length || n <= 0) return [];
  const texts = base.map((e) => writeUltraStar(e.song));
  const out: SongEntry[] = [];
  const day = Date.UTC(2026, 10, 1);
  for (let i = 0; i < n; i++) {
    const r = rng(i * 7919 + 17);
    const k = i % base.length;
    const src = base[k]!;
    const polish = (src.song.header.language ?? "").toLowerCase().startsWith("pol") || r() < 0.15;
    const title = polish ? `${pick(r, WORDS_PL)} ${pick(r, NOUNS_PL)}` : `${pick(r, WORDS_EN)} ${pick(r, NOUNS_EN)}`;
    const id = `${PREFIX}${String(i + 1).padStart(4, "0")}`;
    const keepCover = i % 3 === 0;
    // re-parse a patched chart: realistic per-song cost, independent objects
    const txt = texts[k]!
      .replace(/^#TITLE:.*$/m, `#TITLE:${title} ${i + 1}`)
      .replace(/^#ARTIST:.*$/m, `#ARTIST:${pick(r, ARTISTS)}`)
      .replace(/^#LANGUAGE:.*$/m, `#LANGUAGE:${polish ? "Polish" : "English"}`)
      .replace(/^#COVER:.*\r?\n/m, keepCover ? "$&" : "");
    const song = parseUltraStar(txt);
    const entry: SongEntry = {
      id,
      folder: `stress/${id}`,
      song,
      status: i % 11 === 5 ? "needs-review" : src.status,
      meta: { ...(src.meta ?? {}), importedAt: new Date(day - i * 3_600_000).toISOString() },
    };
    if (src.analysis) entry.analysis = src.analysis;
    if (keepCover && src.coverUrl) entry.coverUrl = src.coverUrl;
    source.set(id, src);
    out.push(entry);
  }
  return out;
}

let installed = false;

/** Wrap a platform so stress ids read their source fixture's files. Idempotent. */
export function installStressRedirects(p: Platform, lookup: (id: string) => SongEntry | undefined) {
  if (installed) return;
  installed = true;
  const fileUrl = p.fileUrl.bind(p);
  const readFile = p.readFile.bind(p);
  const getSong = p.getSong.bind(p);
  const redirect = (e: SongEntry) => (isStressId(e.id) ? source.get(e.id) ?? e : e);
  p.fileUrl = (e, rel) => fileUrl(redirect(e), rel);
  p.readFile = (e, rel) => readFile(redirect(e), rel);
  p.getSong = async (id) => {
    if (!isStressId(id)) return getSong(id);
    const e = lookup(id);
    if (!e) throw new Error(`Unknown song ${id}`);
    return e;
  };
  p.saveSong = ((save) => async (e: SongEntry) => {
    if (isStressId(e.id)) return; // virtual songs are not persisted
    return save(e);
  })(p.saveSong.bind(p));
}
