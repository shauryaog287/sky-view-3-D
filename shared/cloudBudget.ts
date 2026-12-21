/**
 * Keeps the clouds from slowing the site down on devices that cannot afford them.
 *
 * Watches the time between frames while clouds are on screen. When it stays too long, the clouds drop to a cheaper
 * level, and in the end off (at once when hopelessly slow). If turning them off does not help, something else is
 * slow, so the cheapest clouds come back. When there is room again (the map had just been loading, say) they climb
 * back up, but a level that was too slow twice is not tried again.
 */

/** Share of the quality preset's cloud work (pixels, steps) at each level. The last level is no clouds. */
export const CLOUD_LEVELS = [1, 0.6, 0.35, 0] as const;
const OFF = CLOUD_LEVELS.length - 1;

/** Slower than ~31 frames a second: step down. Faster than ~45: there is room to step up. */
const SLOW_MS = 32;
const FAST_MS = 22;
/** With no clouds at all, this much room is enough to try the cheapest ones again. */
const FAST_ENOUGH_MS = 36;
/** The cheapest clouds stay unless the page falls under ~12 frames a second: a sky without its storm is worse. */
const OFF_MS = 80;
/** Under ~6 frames a second no cheaper level would save it: straight to no clouds. */
const HOPELESS_MS = 180;
/** Judge by the middle frame of a window this long, so single hitches (tiles arriving) do not count. */
const WINDOW_MS = 2000;
const MIN_FRAMES = 4;
/** This many good windows in a row before stepping up. */
const GOOD_WINDOWS = 5;
/** Longer gaps are a hidden tab, not a slow frame. */
const PAUSE_MS = 5000;

export class CloudBudget {
  level = 0;
  private times: number[] = [];
  private total = 0;
  private good = 0;
  /** Frames to ignore after a change, which itself can hitch. */
  private skip = 2;
  private beforeOff = 0;
  /** Set once turning the clouds off turned out not to help. */
  private notTheClouds = false;
  private readonly failures = CLOUD_LEVELS.map(() => 0);

  /** Share of the cloud work to do now (0: draw no clouds). */
  get share(): number {
    return CLOUD_LEVELS[this.level];
  }

  /** Call every frame with the time since the last one. `wanted`: clouds would be on screen at this moment. */
  frame(dtMs: number, wanted: boolean) {
    if (!wanted || dtMs <= 0 || dtMs > PAUSE_MS) {
      this.clear();
      return;
    }
    if (this.skip > 0) {
      this.skip--;
      return;
    }
    this.times.push(dtMs);
    this.total += dtMs;
    if (this.total < WINDOW_MS || this.times.length < MIN_FRAMES) return;
    const median = this.times.sort((a, b) => a - b)[this.times.length >> 1];
    this.clear();
    this.judge(median);
  }

  private judge(ms: number) {
    if (this.level === OFF && this.beforeOff) {
      const helped = ms < this.beforeOff * 0.75;
      this.beforeOff = 0;
      if (!helped) {
        this.notTheClouds = true;
        this.go(OFF - 1);
        return;
      }
    }
    if (ms > (this.level === OFF - 1 ? OFF_MS : SLOW_MS)) {
      this.good = 0;
      if (this.level === OFF || (this.level === OFF - 1 && this.notTheClouds)) return;
      this.failures[this.level]++;
      const next = ms > HOPELESS_MS && !this.notTheClouds ? OFF : this.level + 1;
      if (next === OFF) this.beforeOff = ms;
      this.go(next);
      return;
    }
    this.good = ms < (this.level === OFF ? FAST_ENOUGH_MS : FAST_MS) ? this.good + 1 : 0;
    if (this.good >= GOOD_WINDOWS && this.level > 0 && this.failures[this.level - 1] < 2) this.go(this.level - 1);
  }

  private go(level: number) {
    this.level = level;
    this.good = 0;
    this.skip = 2;
  }

  private clear() {
    this.times = [];
    this.total = 0;
  }
}
