// Manual + automated (Playwright) check page for the audio engine. Not part of the app bundle.
import { getAudioEngine } from "../index";
import type { PitchFrame } from "../types";

const out = document.getElementById("out")!;
const log = (s: string) => (out.textContent += s + "\n");

function wav(seconds: number, hz: number, sr = 48000): ArrayBuffer {
  const n = Math.round(seconds * sr);
  const buf = new ArrayBuffer(44 + n * 2);
  const v = new DataView(buf);
  const str = (o: number, s: string) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, "RIFF"); v.setUint32(4, 36 + n * 2, true); str(8, "WAVE"); str(12, "fmt ");
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sr, true); v.setUint32(28, sr * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, "data"); v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.sin((2 * Math.PI * hz * i) / sr) * 8000, true);
  return buf;
}

async function run() {
  const engine = getAudioEngine();
  await engine.resume();
  const res: Record<string, unknown> = { sampleRate: engine.ctx.sampleRate, baseLatency: engine.ctx.baseLatency, outputLatency: (engine.ctx as any).outputLatency };
  res.mics = await engine.listMics();

  // player: monotonic clock + ended callback
  const player = engine.createPlayer();
  await player.load({ audio: wav(1.5, 330) });
  let ended = false;
  player.onEnded(() => (ended = true));
  player.setMixer({ backing: 0.2 });
  player.play(0);
  const times: number[] = [];
  await new Promise<void>((r) => {
    const tick = () => {
      times.push(player.now());
      if (ended || times.length > 400) r();
      else requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  let monotonic = true;
  for (let i = 1; i < times.length; i++) if (times[i] < times[i - 1]) monotonic = false;
  res.player = { duration: player.duration, ended, monotonic, first: times[0], last: times.at(-1), ticks: times.length };

  // mic
  const frames: PitchFrame[] = [];
  const t0 = performance.now();
  const mic = await engine.openMic({ songClock: () => (performance.now() - t0) / 1000 });
  mic.onFrame((f) => frames.push(f));
  await new Promise((r) => setTimeout(r, 4000));
  mic.stop();
  res.mic = { deviceId: mic.deviceId, channel: mic.channel, latencyMs: mic.latencyMs, n: frames.length };
  res.frames = frames.map((f) => [+f.t.toFixed(3), +f.hz.toFixed(1), +f.midi.toFixed(2), +f.clarity.toFixed(2), +f.db.toFixed(1)]);
  res.calibration = await engine.calibrateLatency();
  log(JSON.stringify(res));
  (window as any).__result = res;
}

document.getElementById("go")!.onclick = () => run().catch((e) => ((window as any).__result = { error: String(e?.stack || e) }));
if (location.hash === "#auto") document.getElementById("go")!.click();
