import { beforeAll, describe, expect, it } from "vitest";
import { en } from "./en";
import { pl } from "./pl";
import {
  translate,
  detectLang,
  resolveLang,
  fmtOrdinal,
  isDefaultPlayerName,
  pluralCategory,
  isLangLoaded,
  loadLanguage,
  setLanguage,
  languageReady,
  getLang,
  t,
  type Msg,
} from "./index";

describe("lazy catalogs", () => {
  it("loads only the active language at startup, English bundled; switching loads the next one", async () => {
    // node: navigator.language is not Polish and nothing is stored, so only English is in memory
    expect(getLang()).toBe("en");
    expect(isLangLoaded("en")).toBe(true);
    expect(isLangLoaded("pl")).toBe(false);
    // an unloaded language falls back to English instead of failing
    expect(translate("pl", "common.close")).toBe("Close");
    setLanguage("pl");
    expect(t("common.close")).toBe("Close"); // still English until the catalog arrives
    await languageReady();
    expect(getLang()).toBe("pl");
    expect(t("common.close")).toBe("Zamknij");
    setLanguage("en");
    expect(t("common.close")).toBe("Close"); // loaded: switches synchronously
  });
});

const values = (m: Msg): string[] => (typeof m === "string" ? [m] : Object.values(m).filter((v): v is string => typeof v === "string"));
const placeholders = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

describe("message catalogs", () => {
  it("every English key exists in Polish (and no extras)", () => {
    const enKeys = Object.keys(en).sort();
    const plKeys = Object.keys(pl).sort();
    expect(enKeys.filter((k) => !(k in pl))).toEqual([]);
    expect(plKeys.filter((k) => !(k in en))).toEqual([]);
  });

  it("no catalog value is empty", () => {
    for (const [name, cat] of [["en", en], ["pl", pl]] as const) {
      const empty = Object.entries(cat as Record<string, Msg>).filter(([, m]) => values(m).length === 0 || values(m).some((v) => !v.trim()));
      expect(empty.map(([k]) => `${name}:${k}`)).toEqual([]);
    }
  });

  it("Polish uses the same placeholders as English", () => {
    const bad: string[] = [];
    for (const k of Object.keys(en) as (keyof typeof en)[]) {
      const want = new Set(values(en[k] as Msg).flatMap(placeholders));
      for (const v of values(pl[k])) for (const p of placeholders(v)) if (!want.has(p)) bad.push(`${k}: {${p}}`);
    }
    expect(bad).toEqual([]);
  });

  it("Polish plurals cover one / few / many / other", () => {
    const bad = Object.entries(pl)
      .filter(([, m]) => typeof m === "object")
      .filter(([, m]) => {
        const o = m as Exclude<Msg, string>;
        return !o.one || !o.few || !o.many || !o.other;
      })
      .map(([k]) => k);
    expect(bad).toEqual([]);
    // an English plural stays a plural in Polish
    const lost = (Object.keys(en) as (keyof typeof en)[]).filter((k) => typeof en[k] === "object" && typeof pl[k] !== "object");
    expect(lost).toEqual([]);
  });
});

describe("t()", () => {
  beforeAll(() => loadLanguage("pl"));
  it("interpolates and picks Polish plural forms", () => {
    expect(translate("en", "common.songs", { count: 1 })).toBe("1 song");
    expect(translate("en", "common.songs", { count: 5 })).toBe("5 songs");
    expect(translate("pl", "common.songs", { count: 1 })).toBe("1 piosenka");
    expect(translate("pl", "common.songs", { count: 3 })).toBe("3 piosenki");
    expect(translate("pl", "common.songs", { count: 5 })).toBe("5 piosenek");
    expect(translate("pl", "common.songs", { count: 22 })).toBe("22 piosenki");
    expect(translate("pl", "common.songs", { count: 12 })).toBe("12 piosenek");
    expect(pluralCategory(1.5, "pl")).toBe("other");
    expect(translate("pl", "imp.added", { songs: "2 piosenki" })).toBe("Dodano: 2 piosenki");
  });

  it("detects the language from navigator.language", () => {
    expect(detectLang("pl-PL")).toBe("pl");
    expect(detectLang("pl")).toBe("pl");
    expect(detectLang("en-US")).toBe("en");
    expect(detectLang("de-DE")).toBe("en");
    expect(resolveLang("pl")).toBe("pl");
    expect(resolveLang("en")).toBe("en");
  });

  it("formats ordinals and recognises default player names", () => {
    expect(fmtOrdinal(1, "en")).toBe("1st");
    expect(fmtOrdinal(2, "en")).toBe("2nd");
    expect(fmtOrdinal(3, "en")).toBe("3rd");
    expect(fmtOrdinal(11, "en")).toBe("11th");
    expect(fmtOrdinal(2, "pl")).toBe("2.");
    expect(isDefaultPlayerName("Singer 1")).toBe(true);
    expect(isDefaultPlayerName("Gracz 2")).toBe(true);
    expect(isDefaultPlayerName("Ania")).toBe(false);
  });
});
