import { useEffect, useState } from "react";
import type { SongEntry } from "../chart/types";
import { platform } from "./deps";
import { cachedGenerated, cachedThumb, getGenerated, getThumb, placeholderBackground, thumbKey, THUMB_PX } from "../library/covers";

const cx = (...c: (string | false | undefined)[]) => c.filter(Boolean).join(" ");

const cache = new Map<string, string>();

export function useCoverUrl(e: SongEntry | undefined): string | undefined {
  const key = e ? e.id + "|" + (e.coverUrl ?? e.song.header.cover ?? "") : "";
  const [url, setUrl] = useState<string | undefined>(() => (e ? e.coverUrl ?? cache.get(key) : undefined));
  useEffect(() => {
    if (!e) return setUrl(undefined);
    if (e.coverUrl) return setUrl(e.coverUrl);
    if (cache.has(key)) return setUrl(cache.get(key));
    const rel = e.song.header.cover;
    if (!rel) return setUrl(undefined);
    let alive = true;
    platform
      .fileUrl(e, rel)
      .then((u) => {
        if (!u) return;
        cache.set(key, u);
        if (alive) setUrl(u);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [key]);
  return url;
}

/**
 * Song cover. Default: a ~320 px cached thumbnail (grid, rows, party lists); `full` loads the original
 * (spotlight, song sheet). Songs without art get the generated canvas cover (cached); while either is
 * being made a palette gradient stands in, so nothing pops.
 */
export function Cover({ entry, className, full }: { entry: SongEntry; className?: string; full?: boolean }) {
  const h = entry.song.header;
  const hasArt = !!(entry.coverUrl || h.cover);
  const fullUrl = useCoverUrl(full && hasArt ? entry : undefined);
  const thumbKeyStr = hasArt && !full ? thumbKey(entry) : "";
  const [thumb, setThumb] = useState<string | undefined>(() => (thumbKeyStr ? cachedThumb(entry) : undefined));
  const [failed, setFailed] = useState(false);
  const wantGen = !hasArt || failed;
  const genPx = full ? 640 : THUMB_PX;
  const [gen, setGen] = useState<string | undefined>(() => (wantGen ? cachedGenerated(h.title, h.artist, genPx) : undefined));

  useEffect(() => {
    if (!thumbKeyStr) return setThumb(undefined);
    const hit = cachedThumb(entry);
    if (hit) return setThumb(hit);
    let alive = true;
    void getThumb(entry).then((u) => alive && setThumb(u));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [thumbKeyStr]);

  useEffect(() => {
    if (!wantGen) return;
    const hit = cachedGenerated(h.title, h.artist, genPx);
    if (hit) return setGen(hit);
    let alive = true;
    void getGenerated(h.title, h.artist, genPx).then((u) => alive && setGen(u));
    return () => {
      alive = false;
    };
  }, [wantGen, h.title, h.artist, genPx]);

  useEffect(() => setFailed(false), [entry.id, entry.coverUrl, h.cover]);

  const url = hasArt && !failed ? (full ? fullUrl : thumb) : gen;
  if (url) return <img className={cx("cover-img", className)} src={url} alt="" decoding="async" onError={() => (hasArt && !failed ? setFailed(true) : undefined)} draggable={false} />;
  return <div className={cx("cover-gen cover-gen--pending", className)} style={{ background: placeholderBackground(h.title, h.artist) }} aria-hidden="true" />;
}
