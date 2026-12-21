import { describe, expect, it } from 'vitest';
import { distanceToSphere, earthEdgeRad, maxOffCentreRad } from './mapTilt';

describe('map tilt limit', () => {
  it('leaves the view alone near the ground', () => {
    for (const h of [0, 1000, 20_000, 100_000]) expect(maxOffCentreRad(h)).toBeCloseTo(Math.PI, 6);
  });

  it('still allows a look at the horizon from low orbit', () => {
    expect(maxOffCentreRad(300_000)).toBeGreaterThan(earthEdgeRad(300_000));
  });

  it('keeps the Earth in the middle part of the view from far out', () => {
    for (const h of [3e6, 1e7, 4e7]) expect(maxOffCentreRad(h)).toBeLessThan(earthEdgeRad(h) * 0.36);
  });

  it('finds the ground in the middle of the view', () => {
    expect(distanceToSphere(0, 7000, 6400)).toBeCloseTo(600, 6);
    expect(distanceToSphere(Math.asin(6400 / 7000) - 1e-9, 7000, 6400)).toBeCloseTo(Math.sqrt(7000 ** 2 - 6400 ** 2), 0);
    expect(distanceToSphere(1.3, 7000, 6400)).toBeUndefined();
    expect(distanceToSphere(3, 7000, 6400)).toBeUndefined();
  });

  it('tightens gradually, so zooming out turns the view without a jump', () => {
    let last = maxOffCentreRad(50_000);
    for (let h = 50_000; h < 4e7; h *= 1.02) {
      const now = maxOffCentreRad(h);
      expect(now).toBeLessThanOrEqual(last + 1e-9);
      expect(last - now).toBeLessThan(0.12);
      last = now;
    }
  });
});
