import { useEffect, useState } from "react";
import type { SongEntry } from "../chart/types";
import { platform } from "./deps";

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

function hash(s: string) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

const PALETTES = [
  ["#FF3D8B", "#6B2BFF", "#14082E"],
  ["#3DE0FF", "#7B3DFF", "#0B0A2A"],
  ["#FFC53D", "#FF3D8B", "#2A0B26"],
  ["#7CF0A9", "#2B7BFF", "#071A2A"],
  ["#FF8A3D", "#C23DFF", "#1E0A2A"],
  ["#A98BFF", "#3DE0FF", "#0E0B2F"],
  ["#FF5D6C", "#FFC53D", "#2A0B12"],
];

/** Procedural cover art: neon gradient + soundwave rings + big initials. */
export function GeneratedCover({ title, artist }: { title: string; artist: string }) {
  const h = hash(title + "|" + artist);
  const [a, b, bg] = PALETTES[h % PALETTES.length];
  const rot = (h >> 4) % 360;
  const cx = 30 + ((h >> 8) % 40);
  const cy = 20 + ((h >> 12) % 40);
  const id = "g" + h.toString(36);
  const initials = title
    .replace(/[^\p{L}\p{N} ]/gu, "")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join("");
  const bars = Array.from({ length: 24 }, (_, i) => 8 + (((h >> (i % 24)) ^ (i * 2654435761)) >>> 0) % 26);
  return (
    <div className="cover-gen" style={{ background: bg }} aria-hidden="true">
      <svg viewBox="0 0 100 100" preserveAspectRatio="xMidYMid slice">
        <defs>
          <linearGradient id={id + "l"} gradientTransform={`rotate(${rot} .5 .5)`}>
            <stop offset="0" stopColor={a} />
            <stop offset="1" stopColor={b} />
          </linearGradient>
          <radialGradient id={id + "r"} cx={cx / 100} cy={cy / 100} r="0.8">
            <stop offset="0" stopColor={a} stopOpacity="0.95" />
            <stop offset="0.55" stopColor={b} stopOpacity="0.55" />
            <stop offset="1" stopColor={bg} stopOpacity="0" />
          </radialGradient>
        </defs>
        <rect width="100" height="100" fill={`url(#${id}r)`} />
        {[14, 24, 34, 46, 60].map((r, i) => (
          <circle key={r} cx={cx} cy={cy} r={r} fill="none" stroke={`url(#${id}l)`} strokeOpacity={0.5 - i * 0.08} strokeWidth={0.7} />
        ))}
        <g opacity="0.55">
          {bars.map((v, i) => (
            <rect key={i} x={4 + i * 4} y={96 - v} width="2" height={v} rx="1" fill={`url(#${id}l)`} />
          ))}
        </g>
      </svg>
      <span className="cover-gen__initials">{initials || "K"}</span>
    </div>
  );
}

export function Cover({ entry, className }: { entry: SongEntry; className?: string }) {
  const url = useCoverUrl(entry);
  const [failed, setFailed] = useState(false);
  if (url && !failed) return <img className={className} src={url} alt="" loading="lazy" onError={() => setFailed(true)} draggable={false} />;
  return <GeneratedCover title={entry.song.header.title} artist={entry.song.header.artist} />;
}
