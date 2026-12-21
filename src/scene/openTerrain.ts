import { CustomHeightmapTerrainProvider, GeographicTilingScheme, TerrainProvider } from 'cesium';
import type { AirportIndex } from '../../shared/airports';
import { flatSite, type FlatSite } from '../../shared/terrainFlatten';
import { N, flattenArea } from './terrainHeights';
import { SceneWorker } from './sceneWorker';

/**
 * Real 3D terrain for the whole world without a key: the open "Terrain Tiles" elevation set on AWS (Tilezen/Mapzen
 * Joerd: SRTM, GMTED2010, ETOPO1 and national sources; ~30 m over land). Tiles are Terrarium-encoded PNGs in the
 * web-mercator scheme, decoded in a worker (terrainHeights.ts) into Cesium heightmaps.
 *
 *  - Heights are metres above sea level and are used as-is (sea level = 0), which matches aircraft altitudes and
 *    published airport elevations directly.
 *  - Every airport is flattened to its field elevation and blended into the surrounding terrain
 *    (shared/terrainFlatten.ts), so runways are level while table-top drops and mountains around them are real.
 *  - Sea floor is clamped to 0. Levels beyond the source's zoom are interpolated from the deepest tile.
 *  - Cesium gets geographic tiles, which reach the poles; each is sampled from the web-mercator source tiles under
 *    it. (Web-mercator terrain tiles stop at 85.05°, and the globe had a hole there: a black disc over each pole.)
 *    Beyond 85.05° the height eases from the last source row to the pole's own height.
 *  - Tiles are decoded byte-exact (shared/png.ts), not through a canvas, which would add 256 m spikes.
 */
export const TERRAIN_CREDIT = 'Terrain: Tilezen Terrain Tiles (SRTM, GMTED2010, ETOPO1 and others)';

export class OpenTerrain {
  private worker?: SceneWorker;
  private readonly sites = new Map<string, FlatSite>();

  constructor(private readonly airports: () => AirportIndex | undefined) {}

  create(): TerrainProvider {
    this.worker ??= new SceneWorker();
    const worker = this.worker;
    const tilingScheme = new GeographicTilingScheme();
    const terrain = new CustomHeightmapTerrainProvider({
      width: N,
      height: N,
      tilingScheme,
      credit: TERRAIN_CREDIT,
      callback: (x, y, level) => worker.run('heights', [x, y, level, this.sitesNear(x, y, level)]),
    });
    // Cesium makes up for coarse height maps with more tiles. These are meant to be coarse: ask for as many tiles, and
    // so as sharp a photo on them, as with ordinary ones.
    const error = TerrainProvider.getEstimatedLevelZeroGeometricErrorForAHeightmap(tilingScheme.ellipsoid, 65, tilingScheme.getNumberOfXTilesAtLevel(0));
    terrain.getLevelMaximumGeometricError = (level) => error / 2 ** level;
    return terrain;
  }

  private sitesNear(x: number, y: number, level: number): FlatSite[] {
    const area = flattenArea(x, y, level);
    if (!area) return [];
    return this.airports()?.within(area.lat, area.lon, area.radiusM).map((a) => this.site(a.airport)) ?? [];
  }

  private site(a: Parameters<typeof flatSite>[0] & { ident: string }): FlatSite {
    let s = this.sites.get(a.ident);
    if (!s) this.sites.set(a.ident, (s = flatSite(a)));
    return s;
  }

  destroy() {
    this.worker?.stop();
  }
}
