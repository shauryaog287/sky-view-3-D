import { describe, expect, it } from 'vitest';
import {
  VOLUME_STYLES,
  classifyCloud,
  cloudFadeForDistance,
  cloudFadeForHeight,
  cloudLayersFrom,
  cloudSeed,
  convectiveBaseFt,
  deckLight,
  horizonDipDeg,
  mapSeeThrough,
  volumeLayersFrom,
} from './clouds';
import type { WeatherInfo } from './types';

const w = (x: Partial<WeatherInfo>): WeatherInfo => ({ lat: 28.5, lon: 77.1, fetchedAt: 0, sources: [], ...x });

describe('clouds', () => {
  it('gives every place and hour its own sky, and the same one each time it is asked', () => {
    const noon = Date.UTC(2026, 5, 21, 12, 10);
    const delhi = cloudSeed(28.57, 77.1, noon);
    expect(cloudSeed(28.57, 77.1, noon + 20 * 60_000)).toEqual(delhi);
    expect(cloudSeed(28.57, 77.1, noon + 3_600_000)).not.toEqual(delhi);
    expect(cloudSeed(19.09, 72.87, noon)).not.toEqual(delhi);
    const all = Array.from({ length: 200 }, (_, i) => cloudSeed(i / 3, -i / 2, noon));
    expect(new Set(all.map((s) => s.join())).size).toBe(200);
    for (const [x, y, z] of all) {
      expect(Math.min(x, y, z)).toBeGreaterThanOrEqual(0);
      expect(Math.max(x / 40, y / 40, z)).toBeLessThan(1);
    }
  });

  it('lets the map show through an overcast but keeps scattered clouds solid', () => {
    expect(mapSeeThrough([])).toBe(0);
    expect(mapSeeThrough([0.42])).toBe(0);
    expect(mapSeeThrough([0.7])).toBeGreaterThan(0.3);
    expect(mapSeeThrough([0.97])).toBe(1);
    expect(mapSeeThrough([0.7, 0.7])).toBe(1);
  });

  it('names cloud by height and cover', () => {
    expect(classifyCloud('SCT', 3000)).toBe('cumulus');
    expect(classifyCloud('BKN', 3000)).toBe('stratocumulus');
    expect(classifyCloud('OVC', 800)).toBe('stratus');
    expect(classifyCloud('SCT', 12000)).toBe('altocumulus');
    expect(classifyCloud('OVC', 12000)).toBe('altostratus');
    expect(classifyCloud('BKN', 25000)).toBe('cirrus');
    expect(classifyCloud('FEW', 2500, 'CB')).toBe('towering');
  });
  it('puts the convective base about 400 ft per degree of dew-point spread', () => {
    expect(convectiveBaseFt(30, 20)).toBe(4000);
    expect(convectiveBaseFt(25, 25)).toBe(800);
    expect(convectiveBaseFt(40, 0)).toBe(9000);
    expect(convectiveBaseFt(25, undefined)).toBeUndefined();
  });
  it('uses METAR layers and adds the model cirrus above them', () => {
    const layers = cloudLayersFrom(w({ cloudHigh: 50, metar: { station: 'VIDP', raw: '', obsTime: 0, clouds: [{ cover: 'BKN', baseFt: 3000, type: 'CB' }, { cover: 'OVC', baseFt: 10000 }] } }));
    expect(layers.map((l) => l.kind)).toEqual(['towering', 'altostratus', 'cirrus']);
  });
  it('falls back to the model layers with a dew-point base', () => {
    const layers = cloudLayersFrom(w({ cloudLow: 40, cloudMid: 70, tempC: 30, dewPointC: 22 }));
    expect(layers).toEqual([
      { cover: 'SCT', baseFt: 3200, kind: 'cumulus' },
      { cover: 'BKN', baseFt: 12000, kind: 'altocumulus' },
    ]);
  });
  it('keeps high cloud lit after sunset on the ground', () => {
    expect(horizonDipDeg(9000)).toBeCloseTo(3.05, 1);
    expect(deckLight(-3 + horizonDipDeg(9000)).sun[0]).toBeGreaterThan(deckLight(-3).sun[0]);
  });
  it('turns layers into 3D slabs that do not run into each other', () => {
    const v = volumeLayersFrom([
      { cover: 'BKN', baseFt: 9000, kind: 'altocumulus' },
      { cover: 'SCT', baseFt: 3000, kind: 'cumulus' },
      { cover: 'SCT', baseFt: 4000, kind: 'cumulus' },
    ]);
    // Sorted bottom up; the lower cumulus is cut short below the next base.
    expect(v.map((l) => Math.round(l.baseM))).toEqual([914, 1219, 2743]);
    expect(v[0].topM).toBeLessThanOrEqual(1219 - 150 + 0.5);
    expect(v[1].topM).toBeCloseTo(9000 * 0.3048 - 150, 3);
    // The top layer has room for its full thickness.
    expect(v[2].topM - v[2].baseM).toBe(VOLUME_STYLES.altocumulus.thicknessM);
    expect(v[2].coverage).toBeCloseTo(0.7);
    // Towers stay few whatever the reported cover, and are not cut short.
    const cb = volumeLayersFrom([{ cover: 'BKN', baseFt: 2500, kind: 'towering' }, { cover: 'OVC', baseFt: 10000, kind: 'altostratus' }]);
    expect(cb[0].coverage).toBeLessThan(0.3);
    expect(cb[0].topM - cb[0].baseM).toBe(VOLUME_STYLES.towering.thicknessM);
    expect(volumeLayersFrom(Array(6).fill({ cover: 'FEW', baseFt: 3000, kind: 'cumulus' }))).toHaveLength(4);
  });
  it('keeps one place\'s weather local and out of the view from space', () => {
    // The whole-globe white-out: clouds must be gone well before the camera is in orbit.
    expect(cloudFadeForHeight(5_000)).toBe(1);
    expect(cloudFadeForHeight(300_000)).toBe(0);
    expect(cloudFadeForHeight(4_200_000)).toBe(0);
    expect(cloudFadeForHeight(70_000)).toBeGreaterThan(0);
    expect(cloudFadeForHeight(70_000)).toBeLessThan(1);
    expect(cloudFadeForDistance(10_000)).toBe(1);
    expect(cloudFadeForDistance(500_000)).toBe(0);
  });
  it('paints the twilight sky only around sunrise and sunset, warm toward the sun', () => {
    expect(deckLight(40).skyAlpha).toBe(0);
    expect(deckLight(-30).skyAlpha).toBe(0);
    const dusk = deckLight(-1);
    expect(dusk.skyAlpha).toBeGreaterThan(0.8);
    // Orange toward the sun, cooler away from it, deep blue overhead.
    expect(dusk.hazeSun[0]).toBeGreaterThan(dusk.hazeSun[2] * 2.5);
    expect(dusk.hazeAway[2]).toBeGreaterThan(dusk.hazeAway[0]);
    expect(dusk.zenith[2]).toBeGreaterThan(dusk.zenith[0] * 3);
    // Clouds: blue-violet shadows at sunset, darker every step into the night.
    expect(dusk.ambient[2]).toBeGreaterThan(dusk.ambient[0]);
    const sum = (e: number) => deckLight(e).ambient.reduce((a, b) => a + b, 0);
    expect(sum(20)).toBeGreaterThan(sum(0));
    expect(sum(0)).toBeGreaterThan(sum(-6));
    expect(sum(-6)).toBeGreaterThan(sum(-14));
  });
});
