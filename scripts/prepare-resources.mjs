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
  // Windows 10+ ships bsdtar (System32\tar.exe), which handles zip. Call it by full path: in a Git-bash step a GNU
  // tar comes first on PATH, reads "C:\..." as a remote host ("Cannot connect to C: resolve failed") and can't unzip.
  // Then PowerShell's Expand-Archive, then unzip (Linux / macOS).
  const sysTar = process.platform === "win32" ? join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe") : "tar";
  const attempts = [
    () => execFileSync(sysTar, ["-xf", zip, "-C", tmp], { stdio: "inherit" }),
    () =>
      execFileSync("powershell", ["-NoProfile", "-Command", `Expand-Archive -LiteralPath '${zip}' -DestinationPath '${tmp}' -Force`], {
        stdio: "inherit",
      }),
    () => execFileSync("unzip", ["-o", zip, "-d", tmp], { stdio: "inherit" }),
  ];
  let unpacked = false;
  for (const a of attempts) {
    try {
      a();
      unpacked = true;
      break;
    } catch (e) {
      console.log(`[prepare-resources] unpack attempt failed: ${e.message}`);
    }
  }
  if (!unpacked) throw new Error("could not unpack the uv archive");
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
