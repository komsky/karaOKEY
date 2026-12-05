#!/usr/bin/env node
// Stages runtime resources into src-tauri/resources before `tauri build`:
//   - copies ../analyzer (Python project) to src-tauri/resources/analyzer (no venv/caches/tests)
//   - on Windows (or with --uv-windows), downloads uv.exe into src-tauri/resources/bin if missing
// Usage: node scripts/prepare-resources.mjs [--uv-windows] [--skip-uv]
import { cpSync, existsSync, mkdirSync, rmSync, readdirSync, writeFileSync, statSync } from "node:fs";
import { dirname, join, resolve, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const res = join(root, "src-tauri", "resources");
const args = new Set(process.argv.slice(2));
const UV_VERSION = process.env.UV_VERSION || "latest";

// 1. analyzer source
const src = join(root, "analyzer");
const dst = join(res, "analyzer");
rmSync(dst, { recursive: true, force: true });
// skipped anywhere / only at the analyzer top level
const SKIP = new Set([".venv", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".git"]);
const SKIP_TOP = new Set(["venv", "build", "dist", "tests", ".models", "models"]);
if (existsSync(join(src, "pyproject.toml"))) {
  cpSync(src, dst, {
    recursive: true,
    filter: (p) => {
      const name = basename(p);
      if (p === src) return true;
      if (SKIP.has(name) || name.endsWith(".egg-info") || name.endsWith(".pyc")) return false;
      if (dirname(p) === src && SKIP_TOP.has(name)) return false;
      return true;
    },
  });
  console.log(`[prepare-resources] analyzer -> ${dst}`);
} else {
  mkdirSync(dst, { recursive: true });
  writeFileSync(join(dst, "MISSING.txt"), "analyzer/pyproject.toml was not present at build time\n");
  console.warn("[prepare-resources] WARNING: analyzer/pyproject.toml not found; bundling placeholder");
}

// 2. uv for Windows
const wantUv = !args.has("--skip-uv") && (process.platform === "win32" || args.has("--uv-windows"));
const uvExe = join(res, "bin", "uv.exe");
if (wantUv && !existsSync(uvExe)) {
  mkdirSync(join(res, "bin"), { recursive: true });
  const url =
    UV_VERSION === "latest"
      ? "https://github.com/astral-sh/uv/releases/latest/download/uv-x86_64-pc-windows-msvc.zip"
      : `https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/uv-x86_64-pc-windows-msvc.zip`;
  console.log(`[prepare-resources] downloading ${url}`);
  const r = await fetch(url);
  if (!r.ok) throw new Error(`uv download failed: HTTP ${r.status}`);
  const tmp = join(tmpdir(), `uv-win-${Date.now()}`);
  mkdirSync(tmp, { recursive: true });
  const zip = join(tmp, "uv.zip");
  writeFileSync(zip, Buffer.from(await r.arrayBuffer()));
  // bsdtar ships with Windows 10+ (tar.exe) and handles zip; on Linux fall back to unzip.
  try {
    execFileSync("tar", ["-xf", zip, "-C", tmp], { stdio: "inherit" });
  } catch {
    execFileSync("unzip", ["-o", zip, "-d", tmp], { stdio: "inherit" });
  }
  const find = (d) => {
    for (const e of readdirSync(d)) {
      const p = join(d, e);
      if (statSync(p).isDirectory()) {
        const f = find(p);
        if (f) return f;
      } else if (e.toLowerCase() === "uv.exe") return p;
    }
    return null;
  };
  const found = find(tmp);
  if (!found) throw new Error("uv.exe not found in archive");
  cpSync(found, uvExe);
  rmSync(tmp, { recursive: true, force: true });
  console.log(`[prepare-resources] uv -> ${uvExe}`);
} else if (existsSync(uvExe)) {
  console.log(`[prepare-resources] uv already present at ${uvExe}`);
}
