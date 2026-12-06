/**
 * Web recordings store: IndexedDB database `karaokey-recordings` (separate from the song store so
 * neither needs a schema bump). Blobs play through object URLs; downloads use `<a download>`.
 */
import type { SongEntry } from "../chart/types";
import type { RecordingFile, RecordingsApi } from "./types";

const DB = "karaokey-recordings";
const STORE = "recs";

interface Row {
  meta: RecordingFile;
  blob: Blob;
}

let dbP: Promise<IDBDatabase> | null = null;
function db(): Promise<IDBDatabase> {
  if (!dbP) {
    dbP = new Promise((res, rej) => {
      const req = indexedDB.open(DB, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE);
      };
      req.onsuccess = () => res(req.result);
      req.onerror = () => rej(req.error);
    });
    dbP.catch(() => (dbP = null));
  }
  return dbP;
}
const reqP = <T,>(r: IDBRequest<T>) =>
  new Promise<T>((res, rej) => {
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });

const urls = new Map<string, string>();

export function createWebRecordings(): RecordingsApi | undefined {
  if (typeof indexedDB === "undefined") return undefined;
  return {
    canDownload: typeof document !== "undefined" && "download" in document.createElement("a"),
    async save(entry: SongEntry, f) {
      const id = `${entry.id}/${f.name}`;
      const meta: RecordingFile = {
        id,
        songId: entry.id,
        songTitle: entry.song.header.title,
        songArtist: entry.song.header.artist,
        singer: f.singer,
        kind: f.kind,
        name: f.name,
        createdAt: f.createdAt,
        size: f.blob.size,
        mime: f.blob.type || "audio/webm",
      };
      const d = await db();
      await reqP(d.transaction(STORE, "readwrite").objectStore(STORE).put({ meta, blob: f.blob } satisfies Row, id));
      return meta;
    },
    async list() {
      const d = await db();
      const rows = (await reqP(d.transaction(STORE, "readonly").objectStore(STORE).getAll())) as Row[];
      return rows.map((r) => r.meta).sort((a, b) => b.createdAt - a.createdAt || a.name.localeCompare(b.name));
    },
    async url(rec) {
      const have = urls.get(rec.id);
      if (have) return have;
      const d = await db();
      const row = (await reqP(d.transaction(STORE, "readonly").objectStore(STORE).get(rec.id))) as Row | undefined;
      if (!row) throw new Error("Recording not found");
      const u = URL.createObjectURL(row.blob);
      urls.set(rec.id, u);
      return u;
    },
    async remove(rec) {
      const d = await db();
      await reqP(d.transaction(STORE, "readwrite").objectStore(STORE).delete(rec.id));
      const u = urls.get(rec.id);
      if (u) URL.revokeObjectURL(u);
      urls.delete(rec.id);
    },
  };
}
