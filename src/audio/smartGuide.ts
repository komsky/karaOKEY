/**
 * Smart guide (pure, unit-tested): the guide vocal comes up when the singer is silent or lost for a
 * while during sung lines, and goes back down to the player's own guide level once they are on
 * pitch again. Silence between lines (instrumental parts) does not count.
 */

export interface SmartGuideOptions {
  /** lost this long inside notes before the guide comes up, s (default 2) */
  lostSec?: number;
  /** on pitch this long before it goes back down, s (default 0.8) */
  recoverSec?: number;
  /** guide level while helping (default 0.8) */
  boost?: number;
  /** ramp speeds, level per second */
  upPerSec?: number;
  downPerSec?: number;
}

export interface SmartGuideInput {
  /** a note the singer should be singing is active now */
  inNote: boolean;
  /** the singer is on pitch right now */
  onPitch: boolean;
}

export class SmartGuide {
  readonly lostSec: number;
  readonly recoverSec: number;
  readonly boost: number;
  readonly up: number;
  readonly down: number;
  /** currently helping */
  helping = false;
  /** current output level */
  level = NaN;
  private lostT = 0;
  private goodT = 0;
  private gapT = 0;

  constructor(o: SmartGuideOptions = {}) {
    this.lostSec = o.lostSec ?? 2;
    this.recoverSec = o.recoverSec ?? 0.8;
    this.boost = o.boost ?? 0.8;
    this.up = o.upPerSec ?? 1.2;
    this.down = o.downPerSec ?? 0.5;
  }

  reset() {
    this.helping = false;
    this.lostT = this.goodT = this.gapT = 0;
    this.level = NaN;
  }

  /** advance by dt; `base` is the player's guide level (0..1). Returns the guide level to use. */
  update(dt: number, s: SmartGuideInput, base: number): number {
    if (s.onPitch) {
      this.goodT += dt;
      this.lostT = 0;
      this.gapT = 0;
    } else if (s.inNote) {
      this.lostT += dt;
      this.goodT = 0;
      this.gapT = 0;
    } else if ((this.gapT += dt) > 3) this.lostT = 0; // a long instrumental gap starts a fresh section
    if (!this.helping && this.lostT >= this.lostSec) this.helping = true;
    if (this.helping && this.goodT >= this.recoverSec) this.helping = false;
    const target = this.helping ? Math.max(base, this.boost) : base;
    if (Number.isNaN(this.level)) this.level = base;
    const d = target - this.level;
    this.level += d > 0 ? Math.min(d, this.up * dt) : Math.max(d, -this.down * dt);
    return this.level;
  }
}
