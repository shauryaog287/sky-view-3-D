import { describe, expect, it } from 'vitest';
import { SHARPNESS, SharpnessBudget } from './sharpness';

/** Runs a device for a while: `cost` gives the frame time (ms) at a share of the pixels. Returns the changes made. */
function run(b: SharpnessBudget, seconds: number, cost: (pixels: number) => number, othersFirst = false) {
  let changes = 0;
  for (let t = 0; t < seconds * 1000; ) {
    const before = b.level;
    const dt = Math.max(16.7, cost(b.scale ** 2));
    b.frame(dt, othersFirst);
    if (b.level !== before) changes++;
    t += dt;
  }
  return changes;
}

describe('sharpness budget', () => {
  it('stays fully sharp on a fast device', () => {
    const b = new SharpnessBudget(60, 0.4);
    expect(run(b, 120, () => 12)).toBe(0);
    expect(b.scale).toBe(1);
  });

  it('gets a device that is a little slow to run well with a small step or two', () => {
    const b = new SharpnessBudget(60, 0.4);
    const cost = (p: number) => 8 + 22 * p;
    run(b, 15, cost);
    expect(b.level).toBeGreaterThan(0);
    expect(b.scale).toBeGreaterThanOrEqual(0.72);
    expect(cost(b.scale ** 2)).toBeLessThan(25.2);
  });

  it('goes further down only when really slow, and never below the floor', () => {
    const b = new SharpnessBudget(60, 0.4);
    run(b, 60, (p) => 6 + 90 * p);
    expect(b.scale).toBeLessThan(0.72);
    const c = new SharpnessBudget(60, 0.6);
    run(c, 60, (p) => 6 + 300 * p);
    expect(c.scale).toBe(0.6);
  });

  it('helps a hopelessly slow device at once', () => {
    const b = new SharpnessBudget(60, 0.4);
    run(b, 7, (p) => 20 + 300 * p);
    expect(b.scale).toBe(0.4);
  });

  it('also helps when a single frame takes over a second', () => {
    const b = new SharpnessBudget(60, 0.4);
    run(b, 12, (p) => 200 + 1500 * p);
    expect(b.scale).toBe(0.4);
  });

  it('spares all it can while hopelessly slow, and is sharp again soon after', () => {
    const b = new SharpnessBudget(60, 0.4);
    run(b, 30, () => 200);
    expect(b.scale).toBe(0.4);
    run(b, 45, () => 12);
    expect(b.scale).toBe(1);
  });

  it('goes back to sharp when fewer pixels do not help', () => {
    for (const ms of [34, 60, 110]) {
      const b = new SharpnessBudget(60, 0.4);
      run(b, 30, () => ms);
      expect(b.scale).toBe(1);
      expect(b.adjusting).toBe(false);
    }
  });

  it('comes back up after a slow start', () => {
    const b = new SharpnessBudget(60, 0.4);
    run(b, 8, (p) => 50 * p);
    expect(b.level).toBeGreaterThan(0);
    run(b, 90, () => 12);
    expect(b.scale).toBe(1);
  });

  it('does not keep switching when sharp is just too much', () => {
    const b = new SharpnessBudget(60, 0.4);
    // Full speed one step down, too slow when sharp.
    const cost = (p: number) => (p === 1 ? 30 : 14);
    run(b, 600, cost);
    expect(run(b, 600, cost)).toBeLessThanOrEqual(2);
  });

  it('starts where it left off last time', () => {
    expect(new SharpnessBudget(60, 0.4, 2).scale).toBe(SHARPNESS[2]);
    expect(new SharpnessBudget(60, 0.6, 5).scale).toBe(0.6);
    for (const odd of [NaN, -3, null as unknown as number, 'x' as unknown as number]) expect(new SharpnessBudget(60, 0.4, odd).scale).toBe(1);
  });

  it('lets the clouds give way before the steps that show', () => {
    const b = new SharpnessBudget(60, 0.4);
    run(b, 30, (p) => 10 + 110 * p, true);
    expect(b.scale).toBe(0.72);
    expect(b.adjusting).toBe(false);
    run(b, 30, (p) => 10 + 110 * p);
    expect(b.scale).toBeLessThan(0.72);
  });

  it('knows that 30 frames a second is what the battery saver asks for', () => {
    const b = new SharpnessBudget(30, 0.4);
    run(b, 60, () => 33.4);
    expect(b.scale).toBe(1);
    run(b, 30, (p) => Math.max(33.4, 70 * p));
    expect(b.level).toBeGreaterThan(0);
  });

  it('ignores hitches and hidden tabs', () => {
    const b = new SharpnessBudget(60, 0.4);
    for (let i = 0; i < 3000; i++) b.frame(i % 30 === 0 ? 300 : 16.7);
    for (let i = 0; i < 60; i++) b.frame(60_000);
    expect(b.scale).toBe(1);
  });
});
