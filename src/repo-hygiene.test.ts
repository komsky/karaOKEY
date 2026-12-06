import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

function walk(dir: string, out: string[] = []): string[] {
  for (const n of readdirSync(dir)) {
    if (n === "node_modules" || n.startsWith(".")) continue;
    const p = join(dir, n);
    statSync(p).isDirectory() ? walk(p, out) : out.push(p);
  }
  return out;
}

describe("repo hygiene (Windows builds)", () => {
  it("no two source modules differ only by letter case or extension (Windows is case-insensitive)", () => {
    const seen = new Map<string, string>();
    const clashes: string[] = [];
    for (const f of walk("src")) {
      if (!/\.(ts|tsx)$/.test(f)) continue;
      const key = f.replace(/\.tsx?$/, "").toLowerCase();
      const prev = seen.get(key);
      if (prev && prev !== f) clashes.push(`${prev} <-> ${f}`);
      seen.set(key, f);
    }
    expect(clashes).toEqual([]);
  });
  it("e2e specs never write outside the repo (CI has no /mnt)", () => {
    const bad = walk("e2e").filter((f) => /\.ts$/.test(f) && /["'`]\/mnt\/project-files\/screens/.test(readFileSync(f, "utf8")));
    expect(bad).toEqual([]);
  });
});
