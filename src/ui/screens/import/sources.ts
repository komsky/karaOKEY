/** Audio files picked/dropped on the import screen + Suno link metadata, shared by both import forms. */
import { useEffect, useRef, useState } from "react";
import type { SunoClipInfo, SunoCollectionInfo } from "../../../platform/types";
import { classifySunoLink, type SunoLink } from "../../../platform/suno";
import { platform } from "../../deps";
import { t } from "../../../i18n";

export const AUDIO_EXTS = ["mp3", "wav", "flac", "ogg", "m4a", "opus"];
const AUDIO_RE = new RegExp(`\\.(${AUDIO_EXTS.join("|")})$`, "i");
export const SUNO_RE = /(suno\.(com|ai)\/(song|s)\/[\w-]+)|^[0-9a-f]{8}-[0-9a-f-]{27,}$/i;
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

export interface AudioSrc {
  key: string;
  /** file name with extension */
  fileName: string;
  path?: string; // desktop
  file?: File; // web
  durationSec?: number | null;
  /** ID3 title */
  tagTitle?: string;
}

export const isAudioName = (n: string) => AUDIO_RE.test(n);
export const baseName = (p: string) => p.split(/[\\/]/).pop() ?? p;
export const stripExt = (n: string) => n.replace(/\.[^.]+$/, "");
export const sunoIdOf = (u: string) => UUID_RE.exec(u)?.[0].toLowerCase();

export type CollectionLink = Extract<SunoLink, { kind: "playlist" | "profile" }>;

/**
 * Every Suno link in a blob of text (one per line, or pasted with spaces/commas): song links in `valid`, playlist /
 * profile links in `collections`, duplicates dropped, anything else counted in `invalid`.
 */
export function parseLinks(text: string): { valid: string[]; invalid: number; collections: CollectionLink[] } {
  const parts = text.split(/[\s,;]+/).map((l) => l.trim()).filter(Boolean);
  const seen = new Set<string>();
  const valid: string[] = [];
  const collections: CollectionLink[] = [];
  let invalid = 0;
  for (const p of parts) {
    const l = classifySunoLink(p);
    if (!l) {
      invalid++;
      continue;
    }
    const key = `${l.kind}:${l.kind === "profile" ? l.id.toLowerCase() : l.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (l.kind === "song") valid.push(l.url);
    else collections.push(l);
  }
  return { valid, invalid, collections };
}

export function srcFromPath(path: string): AudioSrc {
  return { key: path, fileName: baseName(path), path };
}
export function srcFromFile(file: File): AudioSrc {
  return { key: `${file.name}:${file.size}:${file.lastModified}`, fileName: file.name, file };
}

/** Merge new files in, dropping duplicates (same key). */
export function addSrcs(prev: AudioSrc[], next: AudioSrc[]): AudioSrc[] {
  const keys = new Set(prev.map((s) => s.key));
  return [...prev, ...next.filter((s) => !keys.has(s.key) && isAudioName(s.fileName))];
}

export async function pickAudioPaths(multiple: boolean): Promise<string[]> {
  const { open } = await import("@tauri-apps/plugin-dialog");
  const res = await open({ multiple, directory: false, filters: [{ name: t("files.audioFilter"), extensions: AUDIO_EXTS }] });
  if (!res) return [];
  return Array.isArray(res) ? res : [res];
}

function fileDuration(file: File): Promise<number | null> {
  return new Promise((resolve) => {
    if (typeof Audio === "undefined") return resolve(null);
    const url = URL.createObjectURL(file);
    const a = new Audio();
    const done = (v: number | null) => {
      URL.revokeObjectURL(url);
      resolve(v);
    };
    a.preload = "metadata";
    a.onloadedmetadata = () => done(Number.isFinite(a.duration) ? a.duration : null);
    a.onerror = () => done(null);
    a.src = url;
  });
}

/** Fill durationSec / tagTitle for the picked files (desktop: analyzer audio_info; web: <audio> metadata). */
export function useAudioDetails(srcs: AudioSrc[], setSrcs: (fn: (s: AudioSrc[]) => AudioSrc[]) => void) {
  const asked = useRef(new Set<string>());
  useEffect(() => {
    const todo = srcs.filter((s) => s.durationSec === undefined && !asked.current.has(s.key));
    if (!todo.length) return;
    todo.forEach((s) => asked.current.add(s.key));
    const apply = (key: string, patch: Partial<AudioSrc>) => setSrcs((all) => all.map((s) => (s.key === key ? { ...s, ...patch } : s)));
    const paths = todo.filter((s) => s.path).map((s) => s.path!);
    if (paths.length && platform.audioInfo) {
      platform
        .audioInfo(paths)
        .then((infos) => infos.forEach((i) => apply(i.path, { durationSec: i.durationSec ?? null, tagTitle: i.title })))
        .catch(() => paths.forEach((p) => apply(p, { durationSec: null })));
    }
    for (const s of todo.filter((x) => x.file)) void fileDuration(s.file!).then((d) => apply(s.key, { durationSec: d }));
  }, [srcs, setSrcs]);
}

/* ------------------------------------------------------------- Suno link info */

export type InfoState = SunoClipInfo | "loading" | undefined;
const infoCache = new Map<string, SunoClipInfo>();
const unreachable = new Map<string, SunoClipInfo>();

/** Suno metadata per link id (debounced, cached for the session; network errors are retried next time). */
export function useSunoInfo(urls: string[]): Record<string, InfoState> {
  const [, setTick] = useState(0);
  const [loading, setLoading] = useState<Set<string>>(new Set());
  const key = urls.map((u) => sunoIdOf(u) ?? u).join(",");
  useEffect(() => {
    if (!platform.sunoInfo) return;
    const want = urls.filter((u) => {
      const id = sunoIdOf(u);
      return id && !infoCache.has(id);
    });
    if (!want.length) return;
    let alive = true;
    const t = setTimeout(() => {
      const ids = want.map((u) => sunoIdOf(u)!);
      setLoading((l) => new Set([...l, ...ids]));
      platform.sunoInfo!(want)
        .then((infos) => {
          infos.forEach((info, i) => {
            const id = info.id ?? ids[i];
            if (id && info.code !== "suno-unreachable") infoCache.set(id, info);
            else if (id) unreachable.set(id, info);
          });
        })
        .catch(() => {})
        .finally(() => {
          setLoading((l) => new Set([...l].filter((x) => !ids.includes(x))));
          if (alive) setTick((n) => n + 1);
        });
    }, 350);
    return () => {
      alive = false;
      clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  const out: Record<string, InfoState> = {};
  for (const u of urls) {
    const id = sunoIdOf(u);
    if (!id) continue;
    out[id] = infoCache.get(id) ?? (loading.has(id) ? "loading" : unreachable.get(id));
  }
  return out;
}

/** Remember clip metadata that arrived with a playlist / profile, so its songs are not looked up one by one. */
export function primeSunoInfo(infos: SunoClipInfo[]) {
  for (const i of infos) if (i.id && !i.error) infoCache.set(i.id.toLowerCase(), i);
}

/* ------------------------------------------------------------- Suno playlists / profiles */

export type CollectionState = SunoCollectionInfo | "loading";
const collCache = new Map<string, SunoCollectionInfo>();
const failed = new Map<string, SunoCollectionInfo>();
const collKey = (l: CollectionLink) => `${l.kind}:${l.kind === "profile" ? l.id.toLowerCase() : l.id}`;

/** Songs in the pasted playlist / profile links (debounced, cached for the session; failures are retried next time). */
export function useSunoCollections(links: CollectionLink[]): Record<string, CollectionState> {
  const [, setTick] = useState(0);
  const [loading, setLoading] = useState<Set<string>>(new Set());
  const key = links.map(collKey).join(",");
  useEffect(() => {
    const want = links.filter((l) => !collCache.has(collKey(l)));
    if (!want.length) return;
    let alive = true;
    const keys = want.map(collKey);
    const timer = setTimeout(() => {
      if (!platform.sunoResolve) {
        for (const l of want)
          collCache.set(collKey(l), { url: l.url, kind: l.kind, id: l.id, clips: [], error: t("suno.collNeedsDesktop"), code: "unsupported" });
        if (alive) setTick((n) => n + 1);
        return;
      }
      setLoading((s) => new Set([...s, ...keys]));
      platform
        .sunoResolve(want.map((l) => l.url))
        .then((res) => {
          res.forEach((c, i) => {
            primeSunoInfo(c.clips ?? []);
            if (c.code !== "suno-unreachable" && c.code !== "analyzer") collCache.set(keys[i], { ...c, clips: c.clips ?? [] });
            else failed.set(keys[i], { ...c, clips: [] });
          });
        })
        .catch(() => {})
        .finally(() => {
          setLoading((s) => new Set([...s].filter((x) => !keys.includes(x))));
          if (alive) setTick((n) => n + 1);
        });
    }, 350);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  const out: Record<string, CollectionState> = {};
  for (const l of links) {
    const k = collKey(l);
    const v = collCache.get(k) ?? (loading.has(k) ? "loading" : failed.get(k));
    if (v) out[l.url] = v;
  }
  return out;
}
