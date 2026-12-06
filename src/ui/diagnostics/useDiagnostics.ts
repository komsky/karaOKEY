/** Shared actions for the diagnostics UI: gather what the page knows, copy / save the report, run the self-test. */
import { useCallback, useState } from "react";
import {
  copyText,
  diagnosticsAvailable,
  diagnosticsReport,
  runSelfTest,
  type ClientInfo,
  type SelfTestReport,
} from "../../platform/diagnostics";
import { useImports } from "../../state/imports";
import { useLibraryStore } from "../../state/library";
import { toast } from "../../state/toasts";

/** Mic names, library stats, recent import errors, user agent (WebView2 version is in it on Windows). */
export async function gatherClientInfo(): Promise<ClientInfo> {
  let mics: string[] = [];
  try {
    const devs = (await navigator.mediaDevices?.enumerateDevices?.()) ?? [];
    mics = devs
      .filter((d) => d.kind === "audioinput")
      .map((d, i) => `${d.label || `(unnamed mic ${i + 1}: grant mic access to see names)`}${d.deviceId === "default" ? " [default]" : ""}`);
  } catch {
    mics = ["(could not list microphones)"];
  }
  const songs = useLibraryStore.getState().songs ?? [];
  const sources: Record<string, number> = {};
  let lowConfidence = 0;
  for (const s of songs) {
    const src = String((s.meta as { source?: string } | undefined)?.source ?? "unknown");
    sources[src] = (sources[src] ?? 0) + 1;
    const conf = (s.analysis as { confidence?: number } | undefined)?.confidence;
    if (typeof conf === "number" && conf < 0.5) lowConfidence++;
  }
  const importErrors = useImports
    .getState()
    .jobs.filter((j) => j.stage === "error")
    .map((j) => ({ label: j.label, stage: j.stage, message: j.message }));
  return {
    userAgent: typeof navigator !== "undefined" ? navigator.userAgent : undefined,
    mics: mics.length ? mics : ["(no microphones found)"],
    library: { songs: songs.length, bySource: sources, lowConfidence },
    importErrors,
  };
}

export function useDiagnosticsActions() {
  const [busy, setBusy] = useState<"" | "copy" | "save">("");
  const [savedPath, setSavedPath] = useState<string>();

  const copy = useCallback(async () => {
    setBusy("copy");
    try {
      const { text } = await diagnosticsReport(await gatherClientInfo(), false);
      if (await copyText(text)) toast("Diagnostics copied: paste them into a message or issue", "ok");
      else toast("Could not copy; use Save report instead", "error");
    } catch (e) {
      toast(`Diagnostics failed: ${String((e as Error)?.message ?? e)}`, "error");
    } finally {
      setBusy("");
    }
  }, []);

  const save = useCallback(async () => {
    setBusy("save");
    try {
      const client = await gatherClientInfo();
      const { text, path } = await diagnosticsReport(client, diagnosticsAvailable);
      if (path) {
        setSavedPath(path);
        await copyText(text);
        toast("Report saved (and copied); its folder is open", "ok");
      } else if (typeof document !== "undefined") {
        // browser build: download the text file
        const url = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
        const a = document.createElement("a");
        a.href = url;
        a.download = `karaokey-diagnostics-${new Date().toISOString().replace(/[:.]/g, "-")}.txt`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 5000);
      }
    } catch (e) {
      toast(`Saving the report failed: ${String((e as Error)?.message ?? e)}`, "error");
    } finally {
      setBusy("");
    }
  }, []);

  return { busy, savedPath, copy, save };
}

export function useSelfTest() {
  const [running, setRunning] = useState(false);
  const [status, setStatus] = useState<string>();
  const [report, setReport] = useState<SelfTestReport>();
  const run = useCallback(async () => {
    setRunning(true);
    setReport(undefined);
    setStatus("Starting the analyzer...");
    try {
      const r = await runSelfTest((m) => setStatus(m));
      setReport(r);
      toast(r.ok ? "Self-test passed: the import pipeline works on this computer" : "Self-test found a problem (see the failed step)", r.ok ? "ok" : "error");
    } catch (e) {
      setReport({ ok: false, steps: [{ name: "self-test", label: "Self-test", ok: false, ms: 0, detail: String((e as Error)?.message ?? e) }] });
    } finally {
      setRunning(false);
      setStatus(undefined);
    }
  }, []);
  return { running, status, report, run };
}
