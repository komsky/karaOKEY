import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  compareVersions,
  formatBytes,
  isQuietRoute,
  parseChangelog,
  parseVersion,
  progressFraction,
  releaseNotesForApp,
  sectionsBetween,
  showUpdatePill,
  whatsNewDecision,
} from "./logic";

describe("versions", () => {
  it("parses and compares like semver", () => {
    expect(parseVersion("0.1.8")?.nums).toEqual([0, 1, 8]);
    expect(parseVersion("v1.2.3-rc.1")?.pre).toBe("rc.1");
    expect(parseVersion("1.2")).toBeNull();
    expect(compareVersions("0.1.9", "0.1.8")).toBeGreaterThan(0);
    expect(compareVersions("0.1.10", "0.1.9")).toBeGreaterThan(0);
    expect(compareVersions("0.2.0", "0.1.99")).toBeGreaterThan(0);
    expect(compareVersions("0.1.8", "0.1.8")).toBe(0);
    expect(compareVersions("0.1.9-rc.1", "0.1.9")).toBeLessThan(0);
    expect(compareVersions("0.1.9-rc.10", "0.1.9-rc.9")).toBeGreaterThan(0);
  });

  it("decides when to show What's new", () => {
    expect(whatsNewDecision(null, "0.1.8")).toBe("remember"); // fresh install
    expect(whatsNewDecision("0.1.8", "0.1.8")).toBe("none");
    expect(whatsNewDecision("0.1.7", "0.1.8")).toBe("show");
    expect(whatsNewDecision("0.1.9", "0.1.8")).toBe("remember"); // downgrade
  });
});

describe("release notes", () => {
  it("keeps only the changelog part of the release body", () => {
    const body = "## 0.1.9\r\n\r\n- Nice thing\r\n\r\n<!-- app-notes-end -->\r\n\r\n---\r\n\r\nAutomated Windows build of x";
    expect(releaseNotesForApp(body)).toBe("## 0.1.9\n\n- Nice thing");
    expect(releaseNotesForApp("- a\n---\ninstall stuff")).toBe("- a");
    expect(releaseNotesForApp("")).toBe("");
  });

  it("parses the changelog and picks the sections since the last run", () => {
    const md = "# Title\nintro\n\n## 0.1.9\n- One\n- Two that\n  wraps\n\n## 0.1.8\n- Old\n\n## 0.1.7\n- Older\n";
    const s = parseChangelog(md);
    expect(s.map((x) => x.version)).toEqual(["0.1.9", "0.1.8", "0.1.7"]);
    expect(s[0].items).toEqual(["One", "Two that wraps"]);
    expect(sectionsBetween(s, "0.1.7", "0.1.9").map((x) => x.version)).toEqual(["0.1.9", "0.1.8"]);
    expect(sectionsBetween(s, "0.1.8", "0.1.8")).toEqual([]);
  });

  it("docs/CHANGELOG.md is newest-first with short bullets", () => {
    const root = join(__dirname, "..", "..", "..");
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string };
    const sections = parseChangelog(readFileSync(join(root, "docs", "CHANGELOG.md"), "utf8"));
    expect(compareVersions(sections[0]?.version ?? "", pkg.version)).toBeLessThanOrEqual(0);
    expect(sections.at(-1)?.version).toBe("0.1.0");
    for (const s of sections) {
      expect(s.items.length, s.version).toBeGreaterThan(0);
      for (const i of s.items) expect(i.length, i).toBeLessThan(220);
    }
    // newest first
    for (let i = 1; i < sections.length; i++) expect(compareVersions(sections[i - 1].version, sections[i].version)).toBeGreaterThan(0);
  });
});

describe("pill + helpers", () => {
  it("never shows while singing, editing or in the party flow", () => {
    const base = { available: true, version: "0.1.9", dismissed: null };
    expect(showUpdatePill({ ...base, route: "library" })).toBe(true);
    expect(showUpdatePill({ ...base, route: "settings" })).toBe(true);
    for (const r of ["sing", "results", "editor", "party", "nextUp", "leaderboard", "setup"] as const) {
      expect(isQuietRoute(r)).toBe(true);
      expect(showUpdatePill({ ...base, route: r })).toBe(false);
    }
    expect(showUpdatePill({ ...base, dismissed: "0.1.9", route: "library" })).toBe(false);
    expect(showUpdatePill({ ...base, dismissed: "0.1.8", route: "library" })).toBe(true);
    expect(showUpdatePill({ ...base, available: false, route: "library" })).toBe(false);
  });

  it("formats sizes and progress", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(41_234_567)).toBe("39.3 MB");
    expect(progressFraction({ received: 50, total: 200 })).toBe(0.25);
    expect(progressFraction({ received: 50, total: 0 })).toBeNull();
    expect(progressFraction({ received: 500, total: 200 })).toBe(1);
  });
});
