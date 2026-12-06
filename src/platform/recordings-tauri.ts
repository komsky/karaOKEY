/**
 * Desktop recordings: files in `<songDir>/recordings/` written with the `write_bytes` command
 * (src-tauri/COMMANDS.md), listed with `list_dir`, deleted with plugin-fs `remove` (fs:allow-remove),
 * played through the asset protocol.
 */
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import type { SongEntry } from "../chart/types";
import type { Platform, RecordingFile, RecordingsApi } from "./types";
import { basename, joinPath } from "./common";
import { parseRecordingName, recordingMime } from "./recordings-common";

async function writeBytes(path: string, data: Uint8Array) {
  try {
    // raw body: no JSON number array for multi-MB files (headers can be missing on WebKitGTK -> fallback)
    await invoke("write_bytes", data, { headers: { path: encodeURIComponent(path) } });
  } catch {
    await invoke("write_bytes", { path, data: Array.from(data) });
  }
}

const dirOf = (p: string) => p.slice(0, p.length - basename(p).length).replace(/[\\/]+$/, "");

export function createTauriRecordings(getPlatform: () => Platform): RecordingsApi {
  return {
    async save(entry: SongEntry, f) {
      const path = joinPath(entry.folder, "recordings", f.name);
      await writeBytes(path, new Uint8Array(await f.blob.arrayBuffer()));
      return {
        id: path,
        path,
        songId: entry.id,
        songTitle: entry.song.header.title,
        songArtist: entry.song.header.artist,
        singer: f.singer,
        kind: f.kind,
        name: f.name,
        createdAt: f.createdAt,
        size: f.blob.size,
        mime: f.blob.type || recordingMime(f.name.split(".").pop() ?? "webm"),
      };
    },
    async list() {
      const songs = await getPlatform().listSongs();
      const out: RecordingFile[] = [];
      await Promise.all(
        songs.map(async (s) => {
          const dir = joinPath(s.folder, "recordings");
          let items: { name: string; path: string; isDir: boolean; size: number; modified: number }[] = [];
          try {
            items = await invoke("list_dir", { path: dir });
          } catch {
            return; // no recordings folder
          }
          for (const it of items) {
            if (it.isDir) continue;
            const p = parseRecordingName(it.name);
            if (!p) continue;
            out.push({
              id: it.path,
              path: it.path,
              songId: s.id,
              songTitle: s.song.header.title,
              songArtist: s.song.header.artist,
              singer: p.singer,
              kind: p.kind,
              name: it.name,
              createdAt: p.createdAt || it.modified,
              size: it.size,
              mime: recordingMime(p.ext),
            });
          }
        }),
      );
      return out.sort((a, b) => b.createdAt - a.createdAt || a.name.localeCompare(b.name));
    },
    async url(rec) {
      return convertFileSrc(rec.path ?? rec.id);
    },
    async remove(rec) {
      const fs = await import("@tauri-apps/plugin-fs");
      await fs.remove(rec.path ?? rec.id);
    },
    async openFolder(rec) {
      await invoke("open_path", { path: dirOf(rec.path ?? rec.id) });
    },
  };
}
