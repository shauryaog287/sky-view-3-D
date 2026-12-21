import { GeographicTilingScheme, Math as CesiumMath } from 'cesium';
import { describe, expect, it } from 'vitest';
import { flattenArea, tileBounds } from './terrainHeights';

describe('terrain height maps', () => {
  it('cover the same ground as the tiles Cesium asks for', () => {
    const scheme = new GeographicTilingScheme();
    for (const [x, y, level] of [[0, 0, 0], [1, 0, 0], [5, 2, 2], [2930, 698, 11], [32767, 16383, 14]]) {
      const r = scheme.tileXYToRectangle(x, y, level);
      const b = tileBounds(x, y, level);
      expect(b.west).toBeCloseTo(CesiumMath.toDegrees(r.west), 9);
      expect(b.south).toBeCloseTo(CesiumMath.toDegrees(r.south), 9);
      expect(b.east).toBeCloseTo(CesiumMath.toDegrees(r.east), 9);
      expect(b.north).toBeCloseTo(CesiumMath.toDegrees(r.north), 9);
    }
  });

  it('look for airports to flatten around a tile, but not on tiles as big as a country', () => {
    expect(flattenArea(1, 0, 3)).toBeUndefined();
    const a = flattenArea(2930, 698, 11)!;
    const b = tileBounds(2930, 698, 11);
    expect(a.lat).toBeCloseTo((b.north + b.south) / 2, 9);
    expect(a.lon).toBeCloseTo((b.east + b.west) / 2, 9);
    expect(a.radiusM).toBeGreaterThan(6000);
    expect(a.radiusM).toBeLessThan(40_000);
  });
});
