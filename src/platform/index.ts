/**
 * Platform entry point. UI code: `import { platform } from "@/platform"`.
 * Picks the Tauri implementation when running inside the desktop shell, else the browser one.
 */
import type { Platform } from "./types";
import type { SongEntry } from "../chart/types";
import { tauriPlatform, addSongPaths, listSongsProgressive as tauriListSongsProgressive } from "./tauri";
import { webPlatform, addDroppedItems } from "./web";
import { webSunoMock } from "./suno-web";

export * from "./types";
export { songStatus, LOW_CONFIDENCE } from "./common";

export const isTauri: boolean = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

export const platform: Platform = isTauri ? tauriPlatform : webPlatform;

/** true when AI imports can run here: the desktop app, or the browser build under the Playwright Suno mock. */
export const canImport: boolean = isTauri || !!webSunoMock();

/**
 * `platform.listSongs()` that can show the library before every song is parsed: on the desktop,
 * `onPartial` gets the first screenful, then the growing list (web: the full list at the end only).
 */
export function listSongsProgressive(onPartial?: (soFar: SongEntry[]) => void): Promise<SongEntry[]> {
  return isTauri ? tauriListSongsProgressive(onPartial) : platform.listSongs();
}

/**
 * Accept dropped UltraStar folders/files anywhere on the window and add them to the library.
 * Web: HTML5 drag-drop into IndexedDB. Desktop: Tauri native drop event (absolute paths) -> copied to library dir.
 * Returns an unsubscribe function. `onAdded(n)` is called with the number of songs added (call useLibrary.refresh()).
 */
export function listenForSongDrops(onAdded: (count: number) => void, onError?: (e: unknown) => void): () => void {
  if (typeof window === "undefined") return () => {};
  if (isTauri) {
    let un: (() => void) | undefined;
    let cancelled = false;
    import("@tauri-apps/api/webview")
      .then(({ getCurrentWebview }) =>
        getCurrentWebview().onDragDropEvent((ev) => {
          if (ev.payload.type === "drop" && ev.payload.paths.length)
            addSongPaths(ev.payload.paths).then(onAdded, onError ?? console.error);
        }),
      )
      .then((u) => (cancelled ? u() : (un = u)))
      .catch(onError ?? console.error);
    return () => {
      cancelled = true;
      un?.();
    };
  }
  const over = (e: DragEvent) => {
    if (e.dataTransfer?.types.includes("Files")) e.preventDefault();
  };
  const drop = (e: DragEvent) => {
    if (!e.dataTransfer?.types.includes("Files")) return;
    e.preventDefault();
    addDroppedItems(e.dataTransfer).then(onAdded, onError ?? console.error);
  };
  window.addEventListener("dragover", over);
  window.addEventListener("drop", drop);
  return () => {
    window.removeEventListener("dragover", over);
    window.removeEventListener("drop", drop);
  };
}
export { recordingFileName, parseRecordingName, recordingStamp } from "./recordings-common";
