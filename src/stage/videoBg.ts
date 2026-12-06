/**
 * Background video (Suno "MP4 video asset" saved as background.mp4, or UltraStar #VIDEO): muted,
 * dimmed, behind the stage, slaved to the song clock. The audio clock is the master: every frame
 * we compare video.currentTime with song time (+ #VIDEOGAP) and seek when they drift apart by more
 * than 80 ms (rate-limited so a slow decoder doesn't seek-storm). playbackRate follows practice speed.
 */

export const VIDEO_DRIFT_SEC = 0.08;
const SEEK_COOLDOWN_MS = 400;

export class VideoBackground {
  readonly el: HTMLVideoElement;
  ready = false;
  failed = false;
  /** diagnostics (dev harness / tests) */
  seeks = 0;
  drift = 0;
  private lastSeekWall = -1e9;

  constructor(
    parent: HTMLElement,
    before: Element | null,
    url: string,
    /** UltraStar #VIDEOGAP: video time = song time + gap (seconds) */
    private gap: number,
    private onState: (ok: boolean) => void,
  ) {
    const v = (this.el = document.createElement("video"));
    v.className = "kst-video";
    v.muted = true;
    v.defaultMuted = true;
    v.playsInline = true;
    v.preload = "auto";
    v.loop = false;
    v.disablePictureInPicture = true;
    v.setAttribute("aria-hidden", "true");
    v.addEventListener("loadeddata", () => {
      if (this.failed) return;
      this.ready = true;
      v.classList.add("kst-on");
      this.onState(true);
    });
    v.addEventListener("error", () => this.fail());
    v.src = url;
    parent.insertBefore(v, before);
  }

  private fail() {
    if (this.failed) return;
    this.failed = true;
    this.ready = false;
    this.el.remove();
    this.onState(false);
  }

  /** call every frame */
  sync(songTime: number, playing: boolean, rate: number) {
    if (!this.ready) return;
    const v = this.el;
    const target = songTime + this.gap;
    const dur = Number.isFinite(v.duration) ? v.duration : Infinity;
    if (target < 0 || target >= dur - 0.05) {
      // before the video starts (countdown / negative gap) or after it ended: hold a frame
      if (!v.paused) v.pause();
      const hold = target < 0 ? 0 : Math.max(0, dur - 0.05);
      if (Math.abs(v.currentTime - hold) > 0.25 && !v.seeking) this.seek(hold);
      this.drift = 0;
      return;
    }
    if (playing) {
      if (Math.abs(v.playbackRate - rate) > 1e-3) v.playbackRate = rate;
      if (v.paused) v.play().catch(() => {});
    } else if (!v.paused) v.pause();
    this.drift = v.currentTime - target;
    if (Math.abs(this.drift) > VIDEO_DRIFT_SEC && !v.seeking) {
      // aim slightly ahead while playing: the seek itself takes a moment
      this.seek(target + (playing ? 0.05 * rate : 0));
    }
  }

  private seek(t: number) {
    const wall = performance.now();
    if (wall - this.lastSeekWall < SEEK_COOLDOWN_MS) return;
    this.lastSeekWall = wall;
    this.seeks++;
    try {
      const v = this.el as HTMLVideoElement & { fastSeek?: (t: number) => void };
      v.currentTime = Math.max(0, t);
    } catch {
      /* not seekable yet */
    }
  }

  dispose() {
    const v = this.el;
    v.pause();
    v.removeAttribute("src");
    v.load();
    v.remove();
  }
}

/** #VIDEOGAP from the chart header (unknown tags land in header.extra), seconds */
export function videoGap(extra: Record<string, string> | undefined): number {
  if (!extra) return 0;
  for (const [k, v] of Object.entries(extra)) {
    if (k.toUpperCase() === "VIDEOGAP") {
      const n = parseFloat(String(v).replace(",", "."));
      return Number.isFinite(n) ? n : 0;
    }
  }
  return 0;
}
