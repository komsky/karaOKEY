/** Plural forms keyed by Intl.PluralRules categories (English: one/other; Polish: one/few/many/other). */
export interface PluralMsg {
  zero?: string;
  one?: string;
  two?: string;
  few?: string;
  many?: string;
  other: string;
}
export type Msg = string | PluralMsg;
export type Lang = "en" | "pl";
export type LangSetting = "auto" | Lang;
export const LANGS: Lang[] = ["en", "pl"];
