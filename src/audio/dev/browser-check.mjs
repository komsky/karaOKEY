// Browser check: node src/audio/dev/browser-check.mjs [port]
// Synthesizes a sung melody WAV, starts Vite on a spare port, opens Chromium with a fake mic
// that plays the WAV, and checks that pitch frames arrive with the right notes.
import { chromium } from "playwright";
import { spawn } from "node:child_process";
import { writeFileSync, mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const port = Number(process.argv[2] || 5183);
const SR = 48000;
const melody = [57, 60, 64, 67, 64, 60]; // A3 C4 E4 G4 E4 C4, 0.5 s each, 0.1 s gap
const NOTE = 0.5, GAP = 0.1;
const total = melody.length * (NOTE + GAP);
const n = Math.round(total * SR);
const data = Buffer.alloc(44 + n * 2);
data.write("RIFF", 0); data.writeUInt32LE(36 + n * 2, 4); data.write("WAVE", 8); data.write("fmt ", 12);
data.writeUInt32LE(16, 16); data.writeUInt16LE(1, 20); data.writeUInt16LE(1, 22); data.writeUInt32LE(SR, 24);
data.writeUInt32LE(SR * 2, 28); data.writeUInt16LE(2, 32); data.writeUInt16LE(16, 34); data.write("data", 36); data.writeUInt32LE(n * 2, 40);
let phase = 0;
for (let i = 0; i < n; i++) {
  const t = i / SR;
  const k = Math.floor(t / (NOTE + GAP));
  const inNote = t - k * (NOTE + GAP) < NOTE;
  const hz = 440 * 2 ** ((melody[k] - 69) / 12) * (1 + 0.004 * Math.sin(2 * Math.PI * 5.5 * t));
  phase += (2 * Math.PI * hz) / SR;
  const s = inNote ? 0.25 * (Math.sin(phase) + 0.5 * Math.sin(2 * phase) + 0.3 * Math.sin(3 * phase) + 0.15 * Math.sin(4 * phase)) / 1.95 : 0;
  data.writeInt16LE(Math.round(s * 32767), 44 + i * 2);
}
const dir = mkdtempSync(path.join(tmpdir(), "karaokey-audio-"));
const wavPath = path.join(dir, "melody.wav");
writeFileSync(wavPath, data);

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../..");
// CHECK_URL=<origin> skips starting Vite (e.g. to test a production build served elsewhere)
const external = process.env.CHECK_URL;
const vite = external ? null : spawn("pnpm", ["vite", "--port", String(port), "--strictPort"], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
if (vite) await new Promise((res, rej) => {
  const to = setTimeout(() => rej(new Error("vite did not start")), 30000);
  vite.stdout.on("data", (d) => { if (String(d).includes("ready") || String(d).includes("Local")) { clearTimeout(to); res(); } });
  vite.on("exit", (c) => rej(new Error("vite exited " + c)));
});
let ok = false;
try {
  const exe = ["/opt/pw-browsers/chromium-1243/chrome-linux64/chrome", "/opt/pw-browsers/chromium-1243/chrome-linux/chrome"].find((f) => existsSync(f));
  const browser = await chromium.launch({
    ...(process.env.PW_DEFAULT_BROWSER || !exe ? {} : { executablePath: exe }),
    args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-audio-capture=${wavPath}`, "--autoplay-policy=no-user-gesture-required"],
  });
  const page = await browser.newPage();
  page.on("console", (m) => console.log("[page]", m.text()));
  page.on("pageerror", (e) => console.log("[pageerror]", e.message));
  await page.goto(`${external || `http://127.0.0.1:${port}`}/src/audio/dev/audio-dev.html#auto`);
  await page.waitForFunction(() => window.__result, null, { timeout: 30000 });
  const res = await page.evaluate(() => window.__result);
  await browser.close();
  if (res.error) throw new Error(res.error);
  const voiced = res.frames.filter((f) => f[1] > 0);
  const notes = new Set(melody);
  const near = voiced.filter((f) => [...notes].some((m) => Math.abs(f[2] - m) < 0.3));
  const hist = {};
  for (const f of voiced) { const m = Math.round(f[2]); hist[m] = (hist[m] || 0) + 1; }
  console.log(JSON.stringify({ ...res, frames: undefined, nFrames: res.frames.length, voiced: voiced.length, onMelody: near.length, hist }, null, 1));
  console.log("sample frames", JSON.stringify(res.frames.slice(40, 60)));
  ok = res.player.ended && res.player.monotonic && res.frames.length > 250 && voiced.length > 150 && near.length / voiced.length > 0.95
    && melody.every((m) => hist[m] > 5);
  console.log(ok ? "BROWSER CHECK OK" : "BROWSER CHECK FAILED");
} finally {
  vite?.kill();
}
process.exit(ok ? 0 : 1);
