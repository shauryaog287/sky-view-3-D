/**
 * Cloud layers from the reported weather, classified the way a meteorologist would by height and cover, with the shape
 * each kind of cloud has. Pure data: the scene turns it into Cesium clouds.
 */
import type { WeatherInfo } from './types';

export type CloudKind = 'cumulus' | 'towering' | 'stratocumulus' | 'stratus' | 'altocumulus' | 'altostratus' | 'cirrus';

export interface CloudLayer {
  /** FEW SCT BKN OVC. */
  cover: string;
  /** Base above ground, feet. */
  baseFt: number;
  kind: CloudKind;
}

export const COVER_FRACTION: Record<string, number> = { FEW: 0.2, SCT: 0.45, BKN: 0.75, OVC: 1 };

export function classifyCloud(cover: string, baseFt: number, type?: 'CB' | 'TCU'): CloudKind {
  if (type) return 'towering';
  if (baseFt >= 20_000) return 'cirrus';
  if (baseFt >= 6500) return cover === 'OVC' ? 'altostratus' : 'altocumulus';
  if (cover === 'OVC') return baseFt < 1500 ? 'stratus' : 'stratocumulus';
  if (cover === 'BKN') return 'stratocumulus';
  return 'cumulus';
}

/**
 * Base of convective cloud above ground from the surface temperature and dew point: air cools about 2.5 °C per
 * 1000 ft faster than its dew point as it rises, so the base is roughly 400 ft per degree of spread.
 */
export function convectiveBaseFt(tempC: number | undefined, dewPointC: number | undefined): number | undefined {
  if (tempC === undefined || dewPointC === undefined) return undefined;
  return Math.min(9000, Math.max(800, Math.round(((tempC - dewPointC) * 400) / 100) * 100));
}

const coverCode = (pct: number | undefined) => (pct === undefined || pct < 10 ? undefined : pct < 30 ? 'FEW' : pct < 55 ? 'SCT' : pct < 85 ? 'BKN' : 'OVC');

/**
 * The layers to draw: METAR layers (up to three, the observer's report) where there is one; otherwise the weather
 * model's low, mid and high cover at typical heights, the low base from temperature and dew point. METARs rarely
 * report cirrus, so the model's high cloud is added above a METAR's layers.
 */
export function cloudLayersFrom(w: WeatherInfo | null): CloudLayer[] {
  if (!w) return [];
  const out: CloudLayer[] = [];
  const metar = w.metar?.clouds.filter((c) => COVER_FRACTION[c.cover]) ?? [];
  if (metar.length) {
    for (const c of metar.slice(0, 3)) out.push({ cover: c.cover, baseFt: c.baseFt, kind: classifyCloud(c.cover, c.baseFt, c.type) });
  } else {
    const low = coverCode(w.cloudLow);
    const mid = coverCode(w.cloudMid);
    if (low) {
      const base = convectiveBaseFt(w.tempC, w.dewPointC) ?? 3500;
      out.push({ cover: low, baseFt: base, kind: classifyCloud(low, base) });
    }
    if (mid) out.push({ cover: mid, baseFt: 12_000, kind: classifyCloud(mid, 12_000) });
  }
  const high = coverCode(w.cloudHigh);
  if (high && !out.some((l) => l.kind === 'cirrus')) out.push({ cover: high === 'OVC' ? 'BKN' : high, baseFt: 30_000, kind: 'cirrus' });
  return out;
}

/**
 * How each kind is drawn as a 3D cloud volume. The renderer carves clouds out of tiling noise inside a slab between
 * the layer's base and top, so these numbers set the look:
 *  - thicknessM: base to top of the layer;
 *  - featureM: width of one noise tile, roughly the spacing of the biggest cloud masses;
 *  - vScale: how tall the noise is relative to its width (tall heaps vs flat sheets);
 *  - detail: how strongly fine noise erodes the edges (cauliflower heaps, ragged cirrus);
 *  - density: thickness of the cloud body (cirrus is a thin veil, cumulonimbus nearly black underneath);
 *  - kindId: the shape of the vertical profile in the shader (flat base, rounded top, anvil...).
 */
export interface VolumeStyle {
  kindId: number;
  thicknessM: number;
  featureM: number;
  vScale: number;
  detail: number;
  density: number;
}

export const VOLUME_STYLES: Record<CloudKind, VolumeStyle> = {
  // Fair-weather cumulus: separate heaps with flat bases, as tall as they are wide.
  cumulus: { kindId: 0, thicknessM: 1600, featureM: 5500, vScale: 0.55, detail: 0.5, density: 1 },
  // Stratocumulus: broad, flattened heaps that join up into a lumpy deck.
  stratocumulus: { kindId: 1, thicknessM: 850, featureM: 7500, vScale: 0.3, detail: 0.3, density: 0.9 },
  // Stratus: a low grey sheet with a soft, barely lumpy top.
  stratus: { kindId: 2, thicknessM: 550, featureM: 10_000, vScale: 0.22, detail: 0.15, density: 0.8 },
  // Altocumulus: many small rounded patches, mid-level.
  altocumulus: { kindId: 3, thicknessM: 550, featureM: 2600, vScale: 0.35, detail: 0.42, density: 0.7 },
  // Altostratus: a thin grey-blue mid-level veil.
  altostratus: { kindId: 4, thicknessM: 900, featureM: 12_000, vScale: 0.22, detail: 0.12, density: 0.45 },
  // Cirrus: high, thin, wispy streaks of ice.
  cirrus: { kindId: 5, thicknessM: 1300, featureM: 22_000, vScale: 0.08, detail: 0.55, density: 0.12 },
  // Cumulonimbus / towering cumulus: a few huge towers up to the tropopause, spreading into an anvil at the top.
  towering: { kindId: 6, thicknessM: 9500, featureM: 11_000, vScale: 1.1, detail: 0.45, density: 1.15 },
};

/** Share of the sky that is cloud for a METAR cover, as the shader's coverage threshold. */
export const VOLUME_COVERAGE: Record<string, number> = { FEW: 0.2, SCT: 0.42, BKN: 0.7, OVC: 0.97 };

/** One layer for the renderer: heights above the ground at the weather point (m), coverage 0..1, and its style. */
export interface VolumeLayer {
  baseM: number;
  topM: number;
  coverage: number;
  style: VolumeStyle;
}

/** The renderer draws at most this many layers. */
export const MAX_VOLUME_LAYERS = 4;

/**
 * Turn reported layers into 3D cloud slabs. Towers are few however much of the sky the METAR says they cover (the
 * report is about the anvils), and a slab is cut short where it would run into the next layer up.
 */
export function volumeLayersFrom(layers: CloudLayer[]): VolumeLayer[] {
  const sorted = [...layers].sort((a, b) => a.baseFt - b.baseFt).slice(0, MAX_VOLUME_LAYERS);
  return sorted.map((l, i) => {
    const style = VOLUME_STYLES[l.kind];
    const baseM = l.baseFt * 0.3048;
    const next = sorted[i + 1];
    const room = next && l.kind !== 'towering' ? next.baseFt * 0.3048 - baseM - 150 : Infinity;
    const topM = baseM + Math.max(150, Math.min(style.thicknessM, room));
    const coverage = l.kind === 'towering' ? 0.22 : (VOLUME_COVERAGE[l.cover] ?? 0.3);
    return { baseM, topM, coverage, style };
  });
}

/**
 * Weather is a report for one place, so clouds are drawn around it and fade out with distance from it (and as the
 * camera climbs away into space), instead of wrapping the whole planet in one airport's weather.
 */
export const LOCAL_CLOUDS = {
  /** Full cover inside this distance from the weather point (m), none beyond the outer one. */
  innerM: 70_000,
  outerM: 150_000,
  /** Camera height (m) where the clouds start to fade, and where they are gone. */
  fadeFromM: 30_000,
  fadeToM: 110_000,
};

const smooth = (e0: number, e1: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
};

/**
 * Where in the endless random cloud field a place's sky starts, in units of the noise tile: another place, or the same
 * place in another hour, gets other clouds. The same place and hour always give the same ones.
 */
export function cloudSeed(latDeg: number, lonDeg: number, timeMs: number): [number, number, number] {
  let h = 2166136261;
  for (const n of [Math.round(latDeg * 100), Math.round(lonDeg * 100), Math.floor(timeMs / 3_600_000)]) {
    h = Math.imul(h ^ n, 16777619);
    h = Math.imul(h ^ (h >>> 15), 2246822507);
  }
  const next = () => {
    h = (h + 0x6d2b79f5) | 0;
    let t = Math.imul(h ^ (h >>> 15), h | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return [next() * 40, next() * 40, next()];
}

/**
 * How far to let the ground show through the clouds on the free map (0: solid, 1: most see-through), from the cover of
 * the layers. A few clouds hide little and stay solid; an overcast would hide the whole map.
 */
export function mapSeeThrough(coverages: number[]): number {
  const covered = 1 - coverages.reduce((open, c) => open * (1 - Math.min(1, Math.max(0, c))), 1);
  return smooth(0.45, 0.85, covered);
}

/** How much of the clouds to show for a camera height: 1 near the ground, 0 from orbit. */
export function cloudFadeForHeight(cameraHeightM: number): number {
  return 1 - smooth(LOCAL_CLOUDS.fadeFromM, LOCAL_CLOUDS.fadeToM, cameraHeightM);
}

/** How much of a layer's cover is left at a distance from the weather point. */
export function cloudFadeForDistance(distanceM: number): number {
  return 1 - smooth(LOCAL_CLOUDS.innerM, LOCAL_CLOUDS.outerM, distanceM);
}

/**
 * How far below the horizon the sun can be and still light something at a height: the horizon dips by about
 * √(2h/R). High cirrus stays lit (pink and gold) well after sunset on the ground.
 */
export function horizonDipDeg(heightM: number): number {
  return (Math.sqrt((2 * Math.max(0, heightM)) / 6_371_000) * 180) / Math.PI;
}

export type Rgb = [number, number, number];

/**
 * Light and sky colours for the sun's elevation as seen from the camera (horizon dip included): direct sun and sky
 * light on cloud decks, the horizon band toward the sun and away from it (where distant cloud fades to), the zenith
 * blue, and how strongly this twilight sky is painted over the plain atmosphere (0 by day and at night).
 */
export interface DeckLight {
  sun: Rgb;
  ambient: Rgb;
  /** Horizon band toward the sun (orange at sunrise and sunset) and away from it (the pink belt). */
  hazeSun: Rgb;
  hazeAway: Rgb;
  zenith: Rgb;
  skyAlpha: number;
}

/**
 * Keyframes from photographs of cloud seas: white decks and pale haze by day; gold light and a warm horizon as the
 * sun gets low; orange-pink tops with blue-violet shadows at sunrise and sunset under an orange band and a deep
 * blue sky; a blue deck under a thin red band in civil twilight; near-black at night.
 */
const DECK_KEYS: [number, DeckLight][] = [
  [-18, { sun: [0, 0, 0], ambient: [0.025, 0.03, 0.05], hazeSun: [0.02, 0.025, 0.04], hazeAway: [0.015, 0.02, 0.035], zenith: [0.01, 0.015, 0.03], skyAlpha: 0 }],
  [-10, { sun: [0, 0, 0], ambient: [0.07, 0.09, 0.19], hazeSun: [0.3, 0.12, 0.1], hazeAway: [0.06, 0.07, 0.13], zenith: [0.03, 0.05, 0.12], skyAlpha: 0.55 }],
  [-4, { sun: [0.32, 0.1, 0.08], ambient: [0.24, 0.3, 0.58], hazeSun: [0.98, 0.4, 0.14], hazeAway: [0.3, 0.3, 0.52], zenith: [0.07, 0.14, 0.34], skyAlpha: 0.85 }],
  [0, { sun: [1.0, 0.5, 0.26], ambient: [0.34, 0.34, 0.54], hazeSun: [1.0, 0.55, 0.2], hazeAway: [0.62, 0.52, 0.68], zenith: [0.14, 0.3, 0.62], skyAlpha: 0.85 }],
  [5, { sun: [1.0, 0.78, 0.55], ambient: [0.46, 0.48, 0.62], hazeSun: [1.0, 0.78, 0.5], hazeAway: [0.62, 0.7, 0.86], zenith: [0.2, 0.42, 0.78], skyAlpha: 0.55 }],
  [15, { sun: [1.0, 0.97, 0.92], ambient: [0.52, 0.57, 0.67], hazeSun: [0.88, 0.91, 0.96], hazeAway: [0.75, 0.82, 0.92], zenith: [0.24, 0.48, 0.84], skyAlpha: 0 }],
];

export function deckLight(elevDeg: number): DeckLight {
  const keys = DECK_KEYS;
  if (elevDeg <= keys[0][0]) return keys[0][1];
  if (elevDeg >= keys[keys.length - 1][0]) return keys[keys.length - 1][1];
  let i = 1;
  while (keys[i][0] < elevDeg) i++;
  const [e0, a] = keys[i - 1];
  const [e1, b] = keys[i];
  const k = (elevDeg - e0) / (e1 - e0);
  const mix = (x: Rgb, y: Rgb): Rgb => [x[0] + (y[0] - x[0]) * k, x[1] + (y[1] - x[1]) * k, x[2] + (y[2] - x[2]) * k];
  return {
    sun: mix(a.sun, b.sun),
    ambient: mix(a.ambient, b.ambient),
    hazeSun: mix(a.hazeSun, b.hazeSun),
    hazeAway: mix(a.hazeAway, b.hazeAway),
    zenith: mix(a.zenith, b.zenith),
    skyAlpha: a.skyAlpha + (b.skyAlpha - a.skyAlpha) * k,
  };
}
