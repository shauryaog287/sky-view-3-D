import { CustomHeightmapTerrainProvider, GeographicTilingScheme, Math as CesiumMath, type TerrainProvider } from 'cesium';
import type { AirportIndex } from '../../shared/airports';
import { BLEND_M, flatSite, flattenHeight, terrariumHeight, type FlatSite } from '../../shared/terrainFlatten';
import { haversineM } from '../../shared/geo';
import { decodePng } from '../../shared/png';

/**
 * Real 3D terrain for the whole world without a key: the open "Terrain Tiles" elevation set on AWS (Tilezen/Mapzen
 * Joerd: SRTM, GMTED2010, ETOPO1 and national sources; ~30 m over land). Tiles are Terrarium-encoded PNGs in the
 * web-mercator scheme, decoded here into Cesium heightmaps.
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
export const TERRAIN_TILES = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium';
export const TERRAIN_CREDIT = 'Terrain: Tilezen Terrain Tiles (SRTM, GMTED2010, ETOPO1 and others)';

const SOURCE_MAX_Z = 14;
const N = 65;
const PX = 256;
const CACHE_TILES = 220;
const MAX_PARALLEL = 10;
/** Last latitude the web-mercator source covers. */
const MERC_MAX_LAT = 85.0511;
/** Ground height at the poles: Arctic sea ice (sea level) and the Antarctic plateau at the South Pole. */
const POLE_H = { north: 0, south: 2835 };

/** Heights in quarter-metres above −100 m (Uint16 keeps the cache small without visible terracing). */
type TileData = Uint16Array;
const enc = (h: number) => Math.max(0, Math.min(65535, Math.round((h + 100) * 4)));
const dec = (v: number) => v / 4 - 100;

export class OpenTerrain {
  private readonly cache = new Map<string, Promise<TileData | undefined>>();
  private active = 0;
  private readonly waiting: (() => void)[] = [];
  private readonly tiling = new GeographicTilingScheme();
  /** Set when a tile could not be fetched (offline, blocked): the globe then simply stays flat there. */
  failures = 0;

  constructor(private readonly airports: () => AirportIndex | undefined) {}

  create(): TerrainProvider {
    return new CustomHeightmapTerrainProvider({
      width: N,
      height: N,
      tilingScheme: this.tiling,
      credit: TERRAIN_CREDIT,
      callback: (x, y, level) => this.heights(x, y, level),
    });
  }

  private async heights(x: number, y: number, level: number): Promise<Float32Array> {
    // Source zoom: a geographic tile is half as wide as a web-mercator tile of the same level, so this samples every
    // second source pixel at the equator (Cesium picks geographic levels one lower than web-mercator ones for the
    // same detail, so the detail matches the web-mercator tiling this replaced).
    const z = Math.min(SOURCE_MAX_Z, level);
    const n = 1 << z;
    const rect = this.tiling.tileXYToRectangle(x, y, level);
    const lats: number[] = [];
    const lons: number[] = [];
    // Heightmaps start at the north-west corner, row by row southwards.
    for (let j = 0; j < N; j++) lats.push(CesiumMath.toDegrees(rect.north - ((rect.north - rect.south) * j) / (N - 1)));
    for (let i = 0; i < N; i++) lons.push(CesiumMath.toDegrees(rect.west + ((rect.east - rect.west) * i) / (N - 1)));
    // Source pixel position of each column and row (rows clamped to the source's latitude range).
    const fxs = lons.map((lon) => ((((lon + 180) / 360) * n) % n + n) % n);
    const fys = lats.map((lat) => {
      const r = CesiumMath.toRadians(Math.max(-MERC_MAX_LAT, Math.min(MERC_MAX_LAT, lat)));
      return Math.min(n - 1e-9, Math.max(0, ((1 - Math.log(Math.tan(Math.PI / 4 + r / 2)) / Math.PI) / 2) * n));
    });
    const keys = new Set<string>();
    for (const fy of fys) for (const fx of fxs) keys.add(`${Math.floor(fx)}/${Math.floor(fy)}`);
    const tiles = new Map<string, TileData>();
    await Promise.all(
      [...keys].map(async (k) => {
        const [tx, ty] = k.split('/').map(Number);
        const data = await this.tile(z, tx, ty);
        // A rejected request makes Cesium fall back to the parent tile's (interpolated) terrain.
        if (!data) throw new Error(`terrain tile ${z}/${tx}/${ty} unavailable`);
        tiles.set(k, data);
      }),
    );
    const out = new Float32Array(N * N);
    const sites = this.sitesNear(rect);
    for (let j = 0; j < N; j++) {
      const lat = lats[j];
      const ty = Math.floor(fys[j]);
      const py = Math.min(PX - 1, Math.max(0, (fys[j] - ty) * PX - 0.5));
      // Past the source's last row: ease to the pole's height so all the meridians meet at one point.
      const over = Math.max(0, (Math.abs(lat) - MERC_MAX_LAT) / (90 - MERC_MAX_LAT));
      const ease = over * over * (3 - 2 * over);
      const poleH = lat > 0 ? POLE_H.north : POLE_H.south;
      for (let i = 0; i < N; i++) {
        const tx = Math.floor(fxs[i]);
        const data = tiles.get(`${tx}/${ty}`) as TileData;
        let h = Math.max(0, bilinear(data, Math.min(PX - 1, Math.max(0, (fxs[i] - tx) * PX - 0.5)), py));
        if (ease > 0) h += (poleH - h) * ease;
        if (sites.length) h = flattenHeight(h, lat, lons[i], sites);
        out[j * N + i] = h;
      }
    }
    return out;
  }

  private sitesNear(rect: { west: number; south: number; east: number; north: number }): FlatSite[] {
    const idx = this.airports();
    if (!idx) return [];
    const lat = CesiumMath.toDegrees((rect.north + rect.south) / 2);
    const lon = CesiumMath.toDegrees((rect.east + rect.west) / 2);
    const radius = haversineM(lat, lon, CesiumMath.toDegrees(rect.north), CesiumMath.toDegrees(rect.east));
    // Whole-continent tiles: nothing to flatten at that scale.
    if (radius > 400_000) return [];
    return idx.within(lat, lon, radius + 6000 + BLEND_M).map((x) => this.site(x.airport));
  }

  private readonly sites = new Map<string, FlatSite>();
  private site(a: Parameters<typeof flatSite>[0] & { ident: string }): FlatSite {
    let s = this.sites.get(a.ident);
    if (!s) this.sites.set(a.ident, (s = flatSite(a)));
    return s;
  }

  private tile(z: number, x: number, y: number): Promise<TileData | undefined> {
    const key = `${z}/${x}/${y}`;
    let p = this.cache.get(key);
    if (p) {
      // Refresh LRU position.
      this.cache.delete(key);
      this.cache.set(key, p);
      return p;
    }
    p = this.load(key).catch(() => {
      this.failures++;
      // Do not cache failures: the tile is retried when requested again.
      this.cache.delete(key);
      return undefined;
    });
    this.cache.set(key, p);
    if (this.cache.size > CACHE_TILES) this.cache.delete(this.cache.keys().next().value as string);
    return p;
  }

  private async load(key: string): Promise<TileData> {
    if (this.active >= MAX_PARALLEL) await new Promise<void>((r) => this.waiting.push(r));
    this.active++;
    try {
      const res = await fetch(`${TERRAIN_TILES}/${key}.png`, { mode: 'cors', credentials: 'omit' });
      if (!res.ok) throw new Error(`terrain ${key}: HTTP ${res.status}`);
      // Decode the PNG ourselves: the browser's canvas readback changes isolated bytes, which turns into 256 m
      // needles in a Terrarium height (see shared/png.ts).
      const png = await decodePng(new Uint8Array(await res.arrayBuffer()));
      if (png.width !== PX || png.height !== PX) throw new Error(`terrain ${key}: ${png.width}×${png.height} tile`);
      const px = png.rgba;
      const out = new Uint16Array(PX * PX);
      for (let i = 0; i < PX * PX; i++) out[i] = enc(terrariumHeight(px[i * 4], px[i * 4 + 1], px[i * 4 + 2]));
      return out;
    } finally {
      this.active--;
      this.waiting.shift()?.();
    }
  }
}

function bilinear(d: TileData, fx: number, fy: number): number {
  const x0 = Math.min(PX - 1, Math.max(0, Math.floor(fx)));
  const y0 = Math.min(PX - 1, Math.max(0, Math.floor(fy)));
  const x1 = Math.min(PX - 1, x0 + 1);
  const y1 = Math.min(PX - 1, y0 + 1);
  const tx = fx - x0;
  const ty = fy - y0;
  const a = dec(d[y0 * PX + x0]);
  const b = dec(d[y0 * PX + x1]);
  const c = dec(d[y1 * PX + x0]);
  const e = dec(d[y1 * PX + x1]);
  return (a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + e * tx) * ty;
}
