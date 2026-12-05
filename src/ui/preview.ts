/** Hover/focus song preview: one shared <audio> element with fade in/out. */
import { create } from "zustand";
import type { SongEntry } from "../chart/types";
import { platform } from "./deps";

export const usePreview = create<{ id?: string }>(() => ({ id: undefined }));

let audio: HTMLAudioElement | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;
let fade: ReturnType<typeof setInterval> | undefined;
let token = 0;
let enabled = true;

export function setPreviewEnabled(on: boolean) {
  enabled = on;
  if (!on) stopPreview();
}

function el() {
  if (!audio) {
    audio = new Audio();
    audio.preload = "auto";
  }
  return audio;
}

function previewStart(e: SongEntry): number {
  const h = e.song.header;
  if (h.previewStart && h.previewStart > 0) return h.previewStart;
  // first chorus if known, else ~first line
  const chorus = e.analysis?.sections.find((s) => /chorus|refren/i.test(s.name));
  if (chorus) return chorus.start;
  const first = e.song.tracks[0]?.lines[0];
  return first ? Math.max(0, first.start - 1) : 20;
}

export function schedulePreview(e: SongEntry, delayMs = 650) {
  if (!enabled) return;
  clearTimeout(timer);
  const my = ++token;
  timer = setTimeout(async () => {
    const rel = e.song.header.audio ?? e.song.header.instrumental;
    if (!rel) return;
    let url = "";
    try {
      url = await platform.fileUrl(e, rel);
    } catch {
      return;
    }
    if (!url || my !== token) return;
    const a = el();
    clearInterval(fade);
    a.src = url;
    a.volume = 0;
    try {
      a.currentTime = previewStart(e);
    } catch {
      /* not seekable yet */
    }
    a.onloadedmetadata = () => {
      if (my === token && a.currentTime < 0.5) a.currentTime = previewStart(e);
    };
    a.play()
      .then(() => {
        if (my !== token) return;
        usePreview.setState({ id: e.id });
        fade = setInterval(() => {
          a.volume = Math.min(0.7, a.volume + 0.05);
          if (a.volume >= 0.7) clearInterval(fade);
        }, 60);
      })
      .catch(() => undefined);
  }, delayMs);
}

export function stopPreview() {
  token++;
  clearTimeout(timer);
  clearInterval(fade);
  usePreview.setState({ id: undefined });
  const a = audio;
  if (!a || a.paused) return;
  fade = setInterval(() => {
    a.volume = Math.max(0, a.volume - 0.1);
    if (a.volume <= 0.01) {
      clearInterval(fade);
      a.pause();
    }
  }, 30);
}
