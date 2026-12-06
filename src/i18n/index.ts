/**
 * Tiny dependency-free i18n.
 * - `t(key, vars)` interpolates `{name}` placeholders; a plural message picks its form from `vars.count`
 *   via Intl.PluralRules (Polish: one / few / many / other).
 * - `useT()` returns `t` and re-renders the component when the language changes.
 * - The language setting ("auto" | "en" | "pl") lives in the settings store (`language`); it is mirrored in
 *   localStorage so the very first paint is already in the right language. "auto" follows navigator.language.
 * - Catalogs load lazily: English is bundled (key source of truth and fallback); any other language is a
 *   separate chunk. This module awaits the active language's catalog at top level, so everything that imports
 *   it (the whole UI) starts with `t()` already synchronous. Switching to a language that is not loaded yet
 *   loads it first, then re-renders. The other catalogs are prefetched when the app is idle.
 */
import { useSyncExternalStore } from "react";
import { en, type MsgKey } from "./en";
import { LANGS, type Lang, type LangSetting, type Msg, type PluralMsg } from "./types";

export type { Lang, LangSetting, Msg, PluralMsg, MsgKey };
export { LANGS } from "./types";

export type Vars = Record<string, string | number | undefined | null>;
export type TFn = (key: MsgKey, vars?: Vars) => string;

type Catalog = Record<MsgKey, Msg>;
const CATALOGS: Partial<Record<Lang, Catalog>> = { en };
const LOADERS: Record<Exclude<Lang, "en">, () => Promise<Catalog>> = {
  pl: () => import("./pl").then((m) => m.pl),
};
const loading = new Map<Lang, Promise<void>>();

/** True when the catalog for `l` is in memory (English always is). */
export function isLangLoaded(l: Lang): boolean {
  return !!CATALOGS[l];
}

/** Load a language's catalog (no-op when loaded). A failed load leaves English as the fallback. */
export function loadLanguage(l: Lang): Promise<void> {
  if (CATALOGS[l]) return Promise.resolve();
  let p = loading.get(l);
  if (!p) {
    p = LOADERS[l as Exclude<Lang, "en">]()
      .then((cat) => {
        CATALOGS[l] = cat;
      })
      .catch((e) => {
        console.warn(`[i18n] could not load the ${l} catalog`, e);
      })
      .finally(() => loading.delete(l));
    loading.set(l, p);
  }
  return p;
}
const STORAGE_KEY = "karaokey.uiLang"; // not "karaokey.language": web platform settings live under karaokey.<key>
/** BCP-47 tags used for Intl formatting */
const LOCALE: Record<Lang, string> = { en: "en-US", pl: "pl-PL" };

export function detectLang(navLang?: string): Lang {
  const l = navLang ?? (typeof navigator !== "undefined" ? navigator.language : "") ?? "";
  return /^pl\b/i.test(l) ? "pl" : "en";
}

export function resolveLang(s: LangSetting | string | undefined | null): Lang {
  return s === "en" || s === "pl" ? s : detectLang();
}

function readStored(): LangSetting {
  try {
    const v = typeof localStorage !== "undefined" ? localStorage.getItem(STORAGE_KEY) : null;
    return v === "en" || v === "pl" ? v : "auto";
  } catch {
    return "auto";
  }
}

let setting: LangSetting = readStored();
let lang: Lang = resolveLang(setting);
const listeners = new Set<() => void>();

// Bootstrap: the active catalog is in memory before any importer runs (first render included).
await loadLanguage(lang);
if (!CATALOGS[lang]) lang = "en";

function applyDocLang() {
  if (typeof document !== "undefined") document.documentElement.lang = lang;
}
applyDocLang();

export function getLang(): Lang {
  return lang;
}
export function getLangSetting(): LangSetting {
  return setting;
}
export function locale(l: Lang = lang): string {
  return LOCALE[l];
}

/** Switch language ("auto" follows the browser / OS). Persists to localStorage; the caller persists the setting. */
export function setLanguage(s: LangSetting | string | undefined | null) {
  const next: LangSetting = s === "en" || s === "pl" ? s : "auto";
  setting = next;
  try {
    if (typeof localStorage !== "undefined") {
      if (next === "auto") localStorage.removeItem(STORAGE_KEY);
      else localStorage.setItem(STORAGE_KEY, next);
    }
  } catch {
    /* ignore */
  }
  const resolved = resolveLang(next);
  if (CATALOGS[resolved]) switchTo(resolved);
  // not loaded yet: switch once it is, unless the setting changed again meanwhile
  else void loadLanguage(resolved).then(() => resolveLang(setting) === resolved && CATALOGS[resolved] && switchTo(resolved));
}

function switchTo(resolved: Lang) {
  if (resolved === lang) return;
  lang = resolved;
  tCache = makeT(lang);
  applyDocLang();
  for (const fn of listeners) fn();
}

/** Resolves when the current language setting's catalog is loaded and active (tests, e2e). */
export async function languageReady(): Promise<void> {
  const want = resolveLang(setting);
  await loadLanguage(want);
  if (resolveLang(setting) === want && CATALOGS[want]) switchTo(want);
}

// Prefetch the other catalogs when idle: instant language switch, and isDefaultPlayerName()
// recognises default names in every language.
if (typeof window !== "undefined") {
  const idle = (window as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number }).requestIdleCallback;
  const prefetch = () => LANGS.forEach((l) => void loadLanguage(l));
  window.setTimeout(() => (idle ? idle(prefetch, { timeout: 5000 }) : prefetch()), 4000);
}

export function subscribeLang(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

const pluralRules = new Map<Lang, Intl.PluralRules>();
export function pluralCategory(n: number, l: Lang = lang): Intl.LDMLPluralRule {
  let r = pluralRules.get(l);
  if (!r) pluralRules.set(l, (r = new Intl.PluralRules(LOCALE[l])));
  return r.select(n);
}

function pick(msg: Msg, count: number | undefined, l: Lang): string {
  if (typeof msg === "string") return msg;
  if (count === undefined) return msg.other;
  const cat = pluralCategory(count, l) as keyof PluralMsg;
  return msg[cat] ?? msg.other;
}

function interpolate(s: string, vars?: Vars): string {
  if (!vars) return s;
  return s.replace(/\{(\w+)\}/g, (m, k: string) => {
    const v = vars[k];
    return v === undefined || v === null ? m : String(v);
  });
}

/** Translate in a given language (tests, phone pages). */
export function translate(l: Lang, key: MsgKey, vars?: Vars): string {
  const msg = CATALOGS[l]?.[key] ?? en[key];
  if (msg === undefined) return key;
  const count = typeof vars?.count === "number" ? vars.count : undefined;
  return interpolate(pick(msg, count, l), vars);
}

function makeT(l: Lang): TFn {
  return (key, vars) => translate(l, key, vars);
}
let tCache: TFn = makeT(lang);

/** Translate in the current language. Prefer `useT()` inside components so they re-render on change. */
export const t: TFn = (key, vars) => tCache(key, vars);

/** True when `key` is a known message key (for keys computed at runtime). */
export function hasKey(key: string): key is MsgKey {
  return Object.prototype.hasOwnProperty.call(en, key);
}

/** React: current language, re-rendering on change. */
export function useLang(): Lang {
  return useSyncExternalStore(subscribeLang, getLang, getLang);
}

/** React: translation function bound to the current language (new identity per language). */
export function useT(): TFn {
  useLang();
  return tCache;
}

/* ---------- formatting ---------- */
const numFmt = new Map<Lang, Intl.NumberFormat>();
export function fmtNumber(n: number, opts?: Intl.NumberFormatOptions, l: Lang = lang): string {
  if (opts) return new Intl.NumberFormat(LOCALE[l], opts).format(n);
  let f = numFmt.get(l); // cached: the sing screen formats scores every frame
  if (!f) numFmt.set(l, (f = new Intl.NumberFormat(LOCALE[l])));
  return f.format(n);
}
export function fmtDate(d: Date | number, opts?: Intl.DateTimeFormatOptions, l: Lang = lang): string {
  return new Intl.DateTimeFormat(LOCALE[l], opts).format(typeof d === "number" ? new Date(d) : d);
}
/** "1st", "2nd" in English; "1." in Polish. */
export function fmtOrdinal(n: number, l: Lang = lang): string {
  if (l === "pl") return `${n}.`;
  const cat = new Intl.PluralRules("en-US", { type: "ordinal" }).select(n);
  const suf = { one: "st", two: "nd", few: "rd" }[cat as "one" | "two" | "few"] ?? "th";
  return `${n}${suf}`;
}
/** Join a list naturally: "A, B and C" / "A, B i C". */
export function fmtList(items: string[], l: Lang = lang): string {
  const LF = (Intl as unknown as { ListFormat?: new (l: string, o: object) => { format(i: string[]): string } }).ListFormat;
  if (LF) return new LF(LOCALE[l], { style: "long", type: "conjunction" }).format(items);
  return items.join(", ");
}

/** "Singer 2" / "Gracz 2" in any loaded language: a placeholder name the user has not changed. */
export function isDefaultPlayerName(name: string): boolean {
  return LANGS.filter(isLangLoaded).some((l) => {
    const pat = translate(l, "player.default", { n: "__N__" }).replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace("__N__", "\\d+");
    return new RegExp(`^${pat}$`).test(name);
  });
}

/** Options for the language picker (Settings, setup wizard). Language names stay in their own language. */
export const LANGUAGE_OPTIONS: { value: LangSetting; label: string }[] = [
  { value: "auto", get label() { return t("lang.auto"); } },
  { value: "en", label: "English" },
  { value: "pl", label: "Polski" },
];

/* ---------- score labels (src/score returns English; translate at display time) ---------- */
const RATING_KEYS: Record<string, MsgKey> = {
  "Tone Deaf": "rating.toneDeaf",
  Amateur: "rating.amateur",
  Wannabe: "rating.wannabe",
  Hopeful: "rating.hopeful",
  "Rising Star": "rating.risingStar",
  "Lead Singer": "rating.leadSinger",
  Superstar: "rating.superstar",
  "Karaoke Legend": "rating.legend",
};
/** Translate a rating title from `ratingTitle()` (unknown titles pass through). */
export function localizeRating(title: string): string {
  const k = RATING_KEYS[title];
  return k ? t(k) : title;
}
const LINE_RATING_KEYS: Record<string, MsgKey> = { perfect: "lr.perfect", great: "lr.great", good: "lr.good", ok: "lr.ok", miss: "lr.miss" };
/** "Perfect", "Great", ... for a LineRating */
export function localizeLineRating(r: string): string {
  const k = LINE_RATING_KEYS[r];
  return k ? t(k) : r;
}
