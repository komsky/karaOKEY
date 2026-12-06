/**
 * Regression guard: finds obvious hard-coded English in JSX (text nodes and user-facing attributes)
 * in the translated folders. Heuristic: anything with two+ letter words that is not wrapped in {t(...)}.
 * Brand names, units and key caps are allowlisted. If this fails, move the text into src/i18n/en.ts + pl.ts.
 */
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(__dirname, "..");
const DIRS = ["ui", "party", "stage", "editor"].map((d) => join(ROOT, d));
const SKIP = /[\\/](dev|__tests__)[\\/]|\.test\.tsx?$/;
/** folders still being built by another stream; translate them when they land (remove from here) */
const PENDING = /(?!)/; // none left (ui/diagnostics is translated)

/** whole strings that may stay as they are */
const ALLOW = new Set(
  [
    "KaraOKEY", "Kara", "OKEY", "Karao", "KEY", "Suno", "UltraStar", "Polski", "English", "MVP", "VS", "II", "OK",
    "Enter", "Esc", "F11", "F12", "Tab", "Shift", "Ctrl", "Alt", "Home", "Del", "ms", "dB", "Hz", "s", "kbd",
    "Advanced", "Proceed", "Show Details", "visit this website", "P1", "P2", "×1.5", "×2",
  ].map((s) => s.toLowerCase()),
);

function files(dir: string): string[] {
  const out: string[] = [];
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) out.push(...files(p));
    else if (/\.tsx$/.test(n) && !SKIP.test(p) && !PENDING.test(p)) out.push(p);
  }
  return out;
}

function suspicious(text: string): boolean {
  const s = text.trim().replace(/&[a-z]+;/g, " ").trim();
  if (!s || ALLOW.has(s.toLowerCase())) return false;
  // needs a real word (2+ letters) that is not just an allowlisted token
  if (/[?:]\s|\.\w|\s[-+*/]\s/.test(s)) return false; // an expression, not prose
  const words = (s.match(/[A-Za-z_][A-Za-z_']+/g) ?? []).filter((w) => !w.startsWith("__")); // cookie names

  return words.some((w) => !ALLOW.has(w.toLowerCase()));
}

export function findUntranslated(src: string): { line: number; text: string }[] {
  const hits: { line: number; text: string }[] = [];
  // strip comments
  const code = src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " ")).replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
  const lines = code.split("\n");
  lines.forEach((ln, i) => {
    // attributes with literal strings
    for (const m of ln.matchAll(/\b(title|aria-label|label|placeholder|alt|hint|lede)="([^"]*)"/g)) {
      if (suspicious(m[2])) hits.push({ line: i + 1, text: m[0] });
    }
    // text between tags on one line: >Some text<
    for (const m of ln.matchAll(/>([^<>{}]+)</g)) {
      if (/=>|&&|\|\||[=;()]/.test(m[1])) continue; // code, not JSX text
      if (suspicious(m[1])) hits.push({ line: i + 1, text: m[1].trim() });
    }
    // a bare text line inside JSX (previous line ends a tag)
    const tr = ln.trim();
    const prev = (lines[i - 1] ?? "").trim();
    if (/^[A-Z][A-Za-z ,.'!?…:·-]*$/.test(tr) && /[^=]>$/.test(prev) && !/^(return|const|let|import|export)\b/.test(tr) && suspicious(tr))
      hits.push({ line: i + 1, text: tr });
  });
  return hits;
}

describe("no hard-coded UI text", () => {
  it("detector catches the obvious cases", () => {
    expect(findUntranslated(`<button title="Close editor">x</button>`)).toHaveLength(1);
    expect(findUntranslated(`<span>Hello there</span>`)).toHaveLength(1);
    expect(findUntranslated(`<b>KaraOKEY</b> <kbd>Enter</kbd>`)).toHaveLength(0);
    expect(findUntranslated(`<span>{t("x")}</span>`)).toHaveLength(0);
    expect(findUntranslated(`<Button onClick={go}>\n  Spin the wheel\n</Button>`)).toHaveLength(1);
  });

  it("translated folders have no untranslated JSX text", () => {
    const report: string[] = [];
    for (const d of DIRS) for (const f of files(d)) for (const h of findUntranslated(readFileSync(f, "utf8"))) report.push(`${relative(ROOT, f)}:${h.line}  ${h.text}`);
    expect(report, "Hard-coded UI text (wrap it in t() and add keys to src/i18n/en.ts + pl.ts):\n" + report.join("\n")).toEqual([]);
  });
});
