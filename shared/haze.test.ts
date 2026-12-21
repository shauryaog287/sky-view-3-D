import { describe, expect, it } from 'vitest';
import { MAP_MAX_HAZE, hazeFor } from './haze';

/** Share of the ground hidden straight below a camera. */
const hidden = (vis: number, h: number, map: number) => {
  const z = hazeFor(vis, h, map);
  return Math.min(z.max, 1 - Math.exp(-h * z.density));
};

describe('haze', () => {
  it('never whitens the Earth seen from space, however bad the visibility', () => {
    for (const vis of [100, 800, 4000, 8600, 14_000])
      for (const h of [110_000, 1e6, 1e7, 4e7]) for (const map of [0, 1]) expect(hidden(vis, h, map)).toBe(0);
  });

  it('keeps the map readable from above the haze', () => {
    for (const vis of [100, 800, 4000, 8600]) for (const h of [4500, 6000, 20_000, 60_000]) expect(hidden(vis, h, 1)).toBeLessThanOrEqual(MAP_MAX_HAZE + 1e-9);
  });

  it('still closes in on a camera inside it, by day-to-day visibility rules', () => {
    // At the reported visibility only about 5 % of an object is left.
    const z = hazeFor(2000, 100, 0);
    expect(1 - Math.exp(-2000 * z.density)).toBeCloseTo(0.95, 2);
    expect(z.max).toBeGreaterThan(0.9);
  });

  it('is off in clear air', () => {
    expect(hazeFor(20_000, 100, 0).density).toBe(0);
  });

  it('changes smoothly while climbing', () => {
    for (const map of [0, 1]) {
      let last = hidden(3000, 500, map);
      for (let h = 500; h < 2e5; h *= 1.002) {
        const now = hidden(3000, h, map);
        expect(Math.abs(now - last)).toBeLessThan(0.01);
        last = now;
      }
    }
  });
});
