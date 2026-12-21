/**
 * Keeps the site smooth on devices that cannot draw it at full sharpness.
 *
 * Watches the time between frames. When it stays too long, the 3D view is drawn with fewer pixels (and matching ground
 * detail), a small step at a time, until it runs well; the page around it stays sharp. When there is room again it
 * steps back up, waiting longer each time that turned out too much. If fewer pixels do not make it faster, something
 * else is slow, and it goes back to being sharp (unless it is so slow that everything has to be spared).
 */

/** Share of the full width and height at each level. */
export const SHARPNESS = [1, 0.85, 0.72, 0.6, 0.5, 0.4] as const;
/**
 * How much longer than intended a frame may take before leaving each level (ms). At 60 frames a second the first,
 * hardly visible steps come under about 40; the ones that show, only under about 31 and 20.
 */
const SLACK_MS = [8.5, 8.5, 15.5, 33, 33, 33];
/** The levels that hardly show. Below them the clouds give way first. */
const MILD = 2;
/** This close to the intended frame time counts as room to step up. */
const ROOM_MS = 3.3;
/** Slower than this (about 8 frames a second): straight to the lowest level. */
const HOPELESS_MS = 120;
/** Judge by the middle half of the frames of a window this long, so hitches (tiles arriving) do not count. */
const WINDOW_MS = 2000;
const MIN_FRAMES = 4;
/** This many good windows in a row before stepping up, and from the levels that show. */
const GOOD_WINDOWS = 4;
const GOOD_WINDOWS_LOW = 2;
/** Wait this long before going back to a level that was too slow; four times longer each time, up to 20 minutes. */
const RETRY_MS = 20_000;
const retryMs = (failures: number) => RETRY_MS * 4 ** Math.min(3, failures);
/** Longer gaps are a hidden tab or a sleeping computer, not a slow frame. */
const PAUSE_MS = 5000;
/** After a change everything is set up afresh, which itself takes a moment; after the page opens, a longer one. */
const SETTLE_MS = 400;
const START_MS = 3000;

export class SharpnessBudget {
  level: number;
  /** In the middle of finding the right level: whatever else saves work should wait. */
  adjusting = false;
  private readonly last: number;
  private readonly targetMs: number;
  private times: number[] = [];
  private total = 0;
  private settle = START_MS;
  private good = 0;
  /** Time spent drawing, ms. */
  private clock = 0;
  private readonly failures = SHARPNESS.map(() => 0);
  private readonly retryAt = SHARPNESS.map(() => 0);
  /** Where the steps down began, to see whether they help. */
  private from?: { level: number; ms: number };
  private uselessUntil = 0;
  private useless = 0;

  /**
   * @param fps frames a second aimed for
   * @param floor least share to go down to
   * @param level where to start: what suited this device last time
   */
  constructor(fps: number, floor: number, level = 0) {
    this.targetMs = 1000 / fps;
    let last = 0;
    while (last + 1 < SHARPNESS.length && SHARPNESS[last + 1] >= floor - 1e-6) last++;
    this.last = last;
    this.level = Math.min(last, Math.max(0, Math.floor(level) || 0));
  }

  get scale(): number {
    return SHARPNESS[this.level];
  }

  /** Call every frame with the time since the last one. `othersFirst`: something else can still give way (clouds). */
  frame(dtMs: number, othersFirst = false) {
    if (dtMs <= 0) return;
    if (dtMs > PAUSE_MS) {
      this.clear();
      return;
    }
    this.clock += dtMs;
    if (this.settle > 0) {
      this.settle -= dtMs;
      return;
    }
    this.times.push(dtMs);
    this.total += dtMs;
    if (this.total < WINDOW_MS || this.times.length < MIN_FRAMES) return;
    const t = this.times.sort((a, b) => a - b).slice(this.times.length >> 2, -(this.times.length >> 2));
    const ms = t.reduce((a, b) => a + b, 0) / t.length;
    this.clear();
    this.judge(ms, othersFirst);
  }

  /** Something else changed how much there is to draw: start measuring afresh. */
  restart() {
    this.clear();
    this.settle = Math.max(this.settle, SETTLE_MS);
    this.from = undefined;
    this.good = 0;
    this.adjusting = false;
  }

  private judge(ms: number, othersFirst: boolean) {
    const slow = ms > this.targetMs + SLACK_MS[this.level];
    if (this.from) {
      const { from } = this;
      const pixels = (this.scale / SHARPNESS[from.level]) ** 2;
      if (!slow || pixels <= 0.55 || this.level === this.last) {
        this.from = undefined;
        // Were it all down to the pixels, the time would have dropped as much as they did. A quarter of that will do.
        if (ms <= HOPELESS_MS && ms > from.ms * (1 - 0.25 * (1 - pixels))) {
          this.uselessUntil = this.clock + 3 * retryMs(this.useless++);
          this.go(from.level);
          this.adjusting = false;
          return;
        }
      }
    }
    if (slow) {
      this.good = 0;
      const hopeless = ms > HOPELESS_MS;
      const wait = !hopeless && (this.clock < this.uselessUntil || (othersFirst && this.level >= MILD));
      this.adjusting = this.level < this.last && !wait;
      if (!this.adjusting) return;
      this.from ??= { level: this.level, ms };
      this.retryAt[this.level] = this.clock + retryMs(this.failures[this.level]++);
      this.go(hopeless ? this.last : this.level + 1);
      return;
    }
    this.adjusting = false;
    this.good = ms < this.targetMs + ROOM_MS ? this.good + 1 : 0;
    if (this.good >= (this.level > MILD ? GOOD_WINDOWS_LOW : GOOD_WINDOWS) && this.level > 0 && this.clock >= this.retryAt[this.level - 1]) this.go(this.level - 1);
  }

  private go(level: number) {
    this.level = level;
    this.good = 0;
    this.settle = SETTLE_MS;
  }

  private clear() {
    this.times = [];
    this.total = 0;
  }
}
