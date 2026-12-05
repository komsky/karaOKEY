/**
 * Dev harness for the editor: `pnpm vite --port 5181 --strictPort`, open
 * http://127.0.0.1:5181/src/editor/dev/harness.html?song=Fixture%20Ch%C3%B3r%20-%20Ma%C5%82a%20Chmurka
 * (&kind=tauri shows the Re-pitch button). Loads a fixture chart straight from fixtures/charts.
 */
import { createRoot } from "react-dom/client";
import { useEffect, useState } from "react";
import "../../styles.css";
import { parseUltraStar, decodeText } from "../../chart";
import type { Analysis, SongEntry } from "../../chart/types";
import type { Platform } from "../../platform/types";
import { EditorScreen } from "../index";

const q = new URLSearchParams(location.search);
const folder = q.get("song") ?? "Fixture Chór - Mała Chmurka";
const base = `/fixtures/charts/${encodeURIComponent(folder)}/`;

const harnessPlatform = {
  kind: (q.get("kind") as Platform["kind"]) ?? "web",
  async fileUrl(_e: SongEntry, rel: string) {
    return base + encodeURIComponent(rel);
  },
  async readFile(_e: SongEntry, rel: string) {
    const r = await fetch(base + encodeURIComponent(rel));
    if (!r.ok) throw new Error(`${r.status} ${rel}`);
    return r.arrayBuffer();
  },
  async saveSong(e: SongEntry) {
    (window as any).__saved = e;
    console.log("[harness] saveSong", e);
  },
  async repitch(e: SongEntry, lines?: number[]) {
    console.log("[harness] repitch", lines);
    return e;
  },
} as unknown as Platform;

async function load(): Promise<SongEntry> {
  const txt = decodeText(await (await fetch(base + "song.txt")).arrayBuffer());
  const song = parseUltraStar(txt);
  let analysis: Analysis | undefined;
  try {
    const r = await fetch(base + "analysis.json");
    if (r.ok && r.headers.get("content-type")?.includes("json")) analysis = await r.json();
  } catch {
    /* none */
  }
  return { id: folder, folder, song, analysis, status: analysis ? "needs-review" : "ready" };
}

function Harness() {
  const [entry, setEntry] = useState<SongEntry | null>(null);
  const [closed, setClosed] = useState<string | null>(null);
  useEffect(() => {
    load().then(setEntry, (e) => setClosed(String(e)));
  }, []);
  if (closed) return <div style={{ color: "#fff", padding: 40, fontFamily: "Inter" }}>{closed}</div>;
  if (!entry) return null;
  return (
    <EditorScreen
      entry={entry}
      platform={harnessPlatform}
      onClose={(saved) => setClosed(saved ? "Closed (saved)" : "Closed (not saved)")}
    />
  );
}

createRoot(document.getElementById("root")!).render(<Harness />);
