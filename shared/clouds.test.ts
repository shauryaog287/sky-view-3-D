import { describe, expect, it } from 'vitest';
import { classifyCloud, cloudLayersFrom, cloudLight, convectiveBaseFt, deckLight, horizonDipDeg } from './clouds';
import type { WeatherInfo } from './types';

const w = (x: Partial<WeatherInfo>): WeatherInfo => ({ lat: 28.5, lon: 77.1, fetchedAt: 0, sources: [], ...x });

describe('clouds', () => {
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
    expect(cloudLight(-3 + horizonDipDeg(9000)).brightness).toBeGreaterThan(cloudLight(-3).brightness);
    expect(cloudLight(30)).toEqual({ rgb: [1, 1, 1], brightness: 1 });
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
