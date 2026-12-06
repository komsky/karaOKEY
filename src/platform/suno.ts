/**
 * Suno link metadata straight from Suno's public clip API (works logged out, for public and private songs).
 * Used by web mode and as the desktop fallback when the analyzer is not set up yet. Browsers may block it
 * (CORS); callers get per-link `error` entries then, never a throw.
 */
import type { SunoClipInfo } from "./types";

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
export const SUNO_CLIP_API = "https://studio-api.prod.suno.com/api/clip/";

export function sunoId(urlOrId: string): string | undefined {
  return UUID_RE.exec(urlOrId)?.[0].toLowerCase();
}

export function clipJsonToInfo(url: string, id: string, c: Record<string, unknown>): SunoClipInfo {
  const md = (c.metadata ?? {}) as Record<string, unknown>;
  const prompt = typeof md.prompt === "string" ? md.prompt : "";
  const dur = typeof md.duration === "number" ? md.duration : typeof c.duration === "number" ? c.duration : null;
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  return {
    url,
    id: str(c.id)?.toLowerCase() ?? id,
    title: str(c.title),
    artist: str(c.display_name) ?? str(c.handle),
    durationSec: dur,
    coverUrl: str(c.image_large_url) ?? str(c.image_url) ?? null,
    hasLyrics: !!prompt.trim(),
    tags: str(md.tags) ?? null,
  };
}

export async function fetchSunoInfoDirect(urls: string[], fetchImpl: typeof fetch = fetch): Promise<SunoClipInfo[]> {
  return Promise.all(
    urls.map(async (url): Promise<SunoClipInfo> => {
      const id = sunoId(url);
      if (!id) return { url, error: "not a Suno song link", code: "suno-bad-link" };
      try {
        const r = await fetchImpl(SUNO_CLIP_API + id);
        if (r.status === 404) return { url, id, error: "Suno has no song at this link", code: "suno" };
        if (!r.ok) return { url, id, error: `Suno answered HTTP ${r.status}`, code: "suno" };
        return clipJsonToInfo(url, id, (await r.json()) as Record<string, unknown>);
      } catch {
        return { url, id, error: "Can't reach Suno from here", code: "suno-unreachable" };
      }
    }),
  );
}
