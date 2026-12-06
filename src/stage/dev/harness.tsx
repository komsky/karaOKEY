/**
 * DEV harness: open http://127.0.0.1:5180/src/stage/dev/harness.html?demo
 * Params: demo (fake singer), duet (2 tracks), duel (2 players one track), screen=results,
 * practice (start in practice mode), transpose=<semitones> & noise=<cents> (flat/sharp demo singer),
 * song=<part of fixture id/title> (bundled fixtures via platform), code (song built in code), silent (no audio),
 * theme=classic (force the classic look), tags=<style tags> (override meta.styleTags, e.g. tags=surf-pop,doo-wop),
 * seek=<sec> (jump there once playing), video=<url> (background video; e.g. a test clip made with
 *   ffmpeg -f lavfi -i testsrc2=size=1280x720:rate=30:duration=90 -c:v libvpx -b:v 1M src/stage/dev/bg-test.webm
 *   then video=/src/stage/dev/bg-test.webm), longline (very long Polish line as the first line).
 */
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { SingScreen, ResultsScreen, type PlayerSetup } from "../index";
import type { SongEntry } from "../../chart/types";
import type { ScoreState, LineRating } from "../../score/types";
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
  return (
    <SingScreen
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
