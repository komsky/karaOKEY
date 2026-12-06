/**
 * DEV harness: open http://127.0.0.1:5180/src/stage/dev/harness.html?demo
 * Params: demo (fake singer), duet (2 tracks), duel (2 players one track), screen=results,
 * practice (start in practice mode), transpose=<semitones> & noise=<cents> (flat/sharp demo singer),
 * song=<part of fixture id/title> (bundled fixtures via platform), code (song built in code), silent (no audio),
 * theme=classic (force the classic look), tags=<style tags> (override meta.styleTags, e.g. tags=surf-pop,doo-wop),
 * seek=<sec> (jump there once playing), video=<url> (background video; e.g. a test clip made with
 *   ffmpeg -f lavfi -i testsrc2=size=1280x720:rate=30:duration=90 -c:v libvpx -b:v 1M src/stage/dev/bg-test.webm
 *   then video=/src/stage/dev/bg-test.webm), longline (very long Polish line as the first line),
 * micAlign=<file sec> (real mic: start the song in step with a looping --use-file-for-fake-audio-capture
 *   file, see e2e/audio-autodelay.spec.ts; exposes __kstEngine.devAudio() / devSetLatency(ms)),
 * progress (party-style live overlay fed by onProgress; React Profiler counts SingScreen renders (actual render time > 0) in
 *   window.__singRenders and overlay renders in window.__overlayRenders, see docs/performance.md).
 */
import { Profiler, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { SingScreen, ResultsScreen, type PlayerSetup } from "../index";
import type { SongEntry } from "../../chart/types";
import type { ScoreState, LineRating } from "../../score/types";
import type { SingScreenProps, StageProgress } from "../types";
import { buildDemoEntry } from "./demoSong";
import { platform } from "@/platform";

const q = new URLSearchParams(location.search);
const duet = q.has("duet");
const duel = q.has("duel");

async function loadEntry(): Promise<SongEntry> {
  if (q.has("code")) return buildDemoEntry(duet);
  const want = (q.get("song") ?? (duet ? "Lanterns" : "Neon")).toLowerCase();
  try {
    const songs = await platform.listSongs();
    const e = songs.find((s) => (s.id + s.song.header.title).toLowerCase().includes(want)) ?? songs[0];
    if (e) {
      if (q.has("silent")) e.song.header.audio = e.song.header.instrumental = e.song.header.vocals = undefined;
      return tweak(e);
    }
  } catch (err) {
    console.warn("platform.listSongs failed", err);
  }
  return tweak(buildDemoEntry(duet));
}

/** dev overrides applied to whichever entry was loaded */
function tweak(e: SongEntry): SongEntry {
  const tags = q.get("tags");
  if (tags !== null) e = { ...e, meta: { ...e.meta, styleTags: tags } };
  if (q.has("longline")) {
    // a very long Polish line (wraps into two rows) + a slightly long one (shrinks), keeping line 0/1 timing
    const LONG = "Przez |ca|łą |noc |tań|czy|li|śmy |na |da|chu |sta|rej |ka|mie|ni|cy, |śpie|wa|jąc |gło|śno |wszyst|kie |pio|sen|ki |z dzie|ciń|stwa";
    const MID = "Zaśpie|wa|my |jesz|cze |raz |przy |świe|tle |księ|ży|ca |nad |Wi|słą";
    const tr = e.song.tracks[0];
    [LONG, MID].forEach((txt, li) => {
      const ln = tr.lines[li];
      if (!ln) return;
      const syls = txt.split("|");
      const d = (ln.end - ln.start) / syls.length;
      const base = ln.notes[0]?.pitch ?? 60;
      ln.notes = syls.map((t, i) => ({ start: ln.start + i * d, duration: d * 0.9, pitch: base + ((i * 2) % 5), text: t, kind: i === 9 ? "golden" : "normal" }));
    });
    (window as any).__longLineStart = tr.lines[0]?.start;
  }
  const video = q.get("video");
  if (video) e.song.header.video = new URL(video, location.href).href;
  return e;
}

const PLAYERS: PlayerSetup[] = duet
  ? [
      { name: "Anna", color: "#FF3D8B", difficulty: "normal", trackIndex: 0 },
      { name: "Tom", color: "#3DE0FF", difficulty: "easy", trackIndex: 1 },
    ]
  : duel
    ? [
        { name: "Anna", color: "#FF3D8B", difficulty: "normal", trackIndex: 0 },
        { name: "Tom", color: "#3DE0FF", difficulty: "easy", trackIndex: 0 },
      ]
    : [{ name: "Anna", color: "#FF3D8B", difficulty: "normal", trackIndex: 0 }];

function fakeResults(n: number): ScoreState[] {
  const rs: LineRating[] = ["perfect", "great", "good", "great", "perfect", "ok", "great", "miss", "good", "perfect", "great", "good", "perfect", "great"];
  return Array.from({ length: n }, (_, i) => ({
    total: i ? 6940 : 8720,
    notes: i ? 6240 : 7890,
    lineBonus: i ? 700 : 830,
    combo: 3,
    maxCombo: i ? 4 : 7,
    lines: rs.map((r, k) => ({ lineIndex: k, score: 600, perfection: { perfect: 1, great: 0.85, good: 0.65, ok: 0.4, miss: 0.1 }[r] - (i ? 0.1 : 0) * (k % 2), rating: r })),
    onPitch: false,
    lastCredit: 0,
    stage: { goldenHit: i ? 3 : 5, goldenTotal: 6, notesHitPct: 0.8 },
  })) as ScoreState[];
}

/** party-like parent: re-renders on every progress snapshot, like PartySingScreen's overlays */
function WithProgress(props: SingScreenProps) {
  const [p, setP] = useState<StageProgress | null>(null);
  const w = window as unknown as { __singRenders?: number; __overlayRenders?: number };
  w.__overlayRenders = (w.__overlayRenders ?? 0) + 1;
  return (
    <>
      <Profiler id="sing" onRender={(_id, _phase, actualMs) => actualMs > 0 && (w.__singRenders = (w.__singRenders ?? 0) + 1)}>
        <SingScreen {...props} onProgress={setP} />
      </Profiler>
      <div style={{ position: "fixed", top: 8, left: 8, color: "#fff", zIndex: 9 }}>{p ? Math.round(p.results[0]?.total ?? 0) : "-"}</div>
    </>
  );
}

function App() {
  const [entry, setEntry] = useState<SongEntry | null>(null);
  const [results, setResults] = useState<ScoreState[] | null>(q.get("screen") === "results" ? fakeResults(PLAYERS.length) : null);
  const [run, setRun] = useState(0);
  useEffect(() => {
    loadEntry().then(setEntry);
  }, []);
  useEffect(() => {
    const s = Number(q.get("seek"));
    if (!entry || !(s > 0)) return;
    const iv = setInterval(() => {
      const eng = (window as any).__kstEngine;
      if (eng?.phase === "playing") {
        eng.devSeek(s);
        clearInterval(iv);
      }
    }, 100);
    return () => clearInterval(iv);
  }, [entry, run]);
  if (!entry) return null;
  if (results)
    return (
      <ResultsScreen
        entry={entry}
        players={PLAYERS}
        results={results}
        onContinue={() => {
          setResults(null);
          setRun((r) => r + 1);
        }}
      />
    );
  const Sing = q.has("progress") ? WithProgress : SingScreen;
  return (
    <Sing
      key={run}
      entry={entry}
      players={PLAYERS}
      demo={q.has("demo")}
      practice={q.has("practice")}
      theme={q.get("theme") === "classic" ? "classic" : "auto"}
      onFinish={(r) => {
        (window as any).__lastResults = r;
        setResults(r);
      }}
      onQuit={() => setRun((r) => r + 1)}
    />
  );
}

createRoot(document.getElementById("root")!).render(<App />);
