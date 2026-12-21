import { describe, expect, it } from 'vitest';
import { CLOUD_LEVELS, CloudBudget } from './cloudBudget';

/** Runs a device for a while: `cost` gives the frame time (ms) at a share of the cloud steps. */
function run(b: CloudBudget, seconds: number, cost: (share: number) => number, wanted = true) {
  for (let t = 0; t < seconds * 1000; ) {
    const dt = cost(b.share);
    b.frame(dt, wanted);
    t += dt;
  }
}

describe('cloud budget', () => {
  it('leaves full clouds alone on a fast device', () => {
    const b = new CloudBudget();
    run(b, 60, () => 16.7);
    expect(b.level).toBe(0);
  });

  it('settles on cheaper clouds when full ones are too slow', () => {
    const b = new CloudBudget();
    run(b, 120, (s) => 10 + 60 * s);
    expect(b.share).toBeGreaterThan(0);
    expect(b.share).toBeLessThan(1);
  });

  it('turns clouds off when even the cheapest ones are what makes it slow', () => {
    const b = new CloudBudget();
    run(b, 60, (s) => (s > 0 ? 300 + 900 * s : 120));
    expect(b.share).toBe(0);
  });

  it('keeps the cheapest clouds when the page is just as slow without them', () => {
    const b = new CloudBudget();
    run(b, 120, (s) => 100 + 10 * s);
    expect(b.share).toBe(CLOUD_LEVELS[CLOUD_LEVELS.length - 2]);
  });

  it('keeps the cheapest clouds while the page is still usable', () => {
    const b = new CloudBudget();
    run(b, 120, (s) => 32 + 70 * s);
    expect(b.share).toBe(CLOUD_LEVELS[CLOUD_LEVELS.length - 2]);
  });

  it('drops the clouds at once on a hopelessly slow device', () => {
    const b = new CloudBudget();
    run(b, 5, (s) => (s > 0 ? 900 : 120));
    expect(b.share).toBe(0);
  });

  it('brings clouds back on a mid-speed device after a heavy page load', () => {
    const b = new CloudBudget();
    run(b, 5, () => 400);
    run(b, 60, (s) => 30 + 8 * s);
    expect(b.share).toBeGreaterThan(0);
  });

  it('comes back up after a slow start, without bouncing forever', () => {
    const b = new CloudBudget();
    run(b, 5, () => 80);
    expect(b.level).toBeGreaterThan(0);
    run(b, 120, () => 16.7);
    expect(b.level).toBe(0);

    // Too slow at full detail, but fast one level down: it may retry once, then must stay put.
    const c = new CloudBudget();
    const cost = (s: number) => (s === 1 ? 70 : 16.7);
    run(c, 120, cost);
    let changes = 0;
    let last = c.level;
    for (let i = 0; i < 20_000; i++) {
      c.frame(cost(c.share), true);
      if (c.level !== last) changes++;
      last = c.level;
    }
    expect(changes).toBe(0);
    expect(c.level).toBe(1);
  });

  it('ignores hidden tabs, single hitches and times when no clouds would show', () => {
    const b = new CloudBudget();
    for (let i = 0; i < 2000; i++) b.frame(i % 40 === 0 ? 400 : 16.7, true);
    for (let i = 0; i < 50; i++) b.frame(60_000, true);
    run(b, 60, () => 200, false);
    expect(b.level).toBe(0);
  });
});
