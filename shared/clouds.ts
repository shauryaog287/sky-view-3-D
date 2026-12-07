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

/** Shape of one kind of cloud: puff width (m), height as a share of width, how many per unit cover, spread radius (m). */
export interface CloudShape {
  width: [number, number];
  aspect: [number, number];
  /** Cesium cloud slice: lower is wispier, higher is puffier. */
  slice: [number, number];
  density: number;
  radiusM: number;
  /** Puffs stacked on top of each other (towering cumulus and cumulonimbus). */
  stack: number;
}

export const CLOUD_SHAPES: Record<CloudKind, CloudShape> = {
  // Fair-weather cumulus: separate heaps with flat bases, about half as tall as wide.
  cumulus: { width: [500, 1600], aspect: [0.45, 0.7], slice: [0.36, 0.5], density: 1, radiusM: 16_000, stack: 1 },
  // Cumulonimbus / towering cumulus: few, huge, several kilometres tall.
  towering: { width: [3600, 6500], aspect: [0.8, 1.0], slice: [0.42, 0.52], density: 0.05, radiusM: 26_000, stack: 12 },
  // Stratocumulus: broad, flattened heaps that join up into a deck.
  stratocumulus: { width: [1400, 3200], aspect: [0.2, 0.3], slice: [0.4, 0.5], density: 1.3, radiusM: 16_000, stack: 1 },
  // Stratus: a low, featureless grey sheet.
  stratus: { width: [2500, 5000], aspect: [0.1, 0.15], slice: [0.45, 0.5], density: 1.1, radiusM: 16_000, stack: 1 },
  // Altocumulus: many small rounded patches in rows, mid-level.
  altocumulus: { width: [300, 900], aspect: [0.25, 0.35], slice: [0.34, 0.44], density: 1.4, radiusM: 20_000, stack: 1 },
  // Altostratus: a thin grey-blue mid-level veil.
  altostratus: { width: [3000, 6000], aspect: [0.06, 0.09], slice: [0.3, 0.38], density: 0.8, radiusM: 22_000, stack: 1 },
  // Cirrus: high, very thin, wispy streaks of ice.
  cirrus: { width: [3000, 9000], aspect: [0.035, 0.06], slice: [0.24, 0.31], density: 0.35, radiusM: 35_000, stack: 1 },
};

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
 * How far below the horizon the sun can be and still light something at a height: the horizon dips by about
 * √(2h/R). High cirrus stays lit (pink and gold) well after sunset on the ground.
 */
export function horizonDipDeg(heightM: number): number {
  return (Math.sqrt((2 * Math.max(0, heightM)) / 6_371_000) * 180) / Math.PI;
}

/** Colour and brightness of sunlit cloud for a solar elevation (as seen from the cloud): white, gold, pink, dark. */
export function cloudLight(elevDeg: number): { rgb: [number, number, number]; brightness: number } {
  if (elevDeg >= 10) return { rgb: [1, 1, 1], brightness: 1 };
  if (elevDeg >= 2) {
    const k = (elevDeg - 2) / 8;
    return { rgb: [1, 0.84 + 0.16 * k, 0.66 + 0.34 * k], brightness: 0.9 + 0.1 * k };
  }
  if (elevDeg >= -2) {
    const k = (elevDeg + 2) / 4;
    return { rgb: [1, 0.62 + 0.22 * k, 0.6 + 0.06 * k], brightness: 0.62 + 0.28 * k };
  }
  if (elevDeg >= -8) {
    const k = (elevDeg + 8) / 6;
    return { rgb: [0.55 + 0.45 * k, 0.55 + 0.07 * k, 0.72 - 0.12 * k], brightness: 0.18 + 0.44 * k };
  }
  return { rgb: [0.5, 0.55, 0.7], brightness: 0.14 };
}

/**
 * How each kind is drawn as a continuous deck (the cloud sea seen from above, the ceiling seen from below):
 * size of the lumps (m), how thick the layer is (m), how strongly the lumps catch the light, opacity, and whether
 * near puffs are drawn as separate 3D clouds instead (the deck then only fills in the distance).
 */
export interface DeckStyle {
  kindId: number;
  featureM: number;
  thicknessM: number;
  bump: number;
  opacity: number;
  nearPuffs: boolean;
}

export const DECK_STYLES: Record<Exclude<CloudKind, 'towering'>, DeckStyle> = {
  cumulus: { kindId: 0, featureM: 2200, thicknessM: 1200, bump: 1.6, opacity: 1, nearPuffs: true },
  stratocumulus: { kindId: 1, featureM: 3600, thicknessM: 700, bump: 1.25, opacity: 1, nearPuffs: false },
  stratus: { kindId: 2, featureM: 5500, thicknessM: 450, bump: 0.35, opacity: 1, nearPuffs: false },
  altocumulus: { kindId: 3, featureM: 850, thicknessM: 350, bump: 0.9, opacity: 0.95, nearPuffs: false },
  altostratus: { kindId: 4, featureM: 6000, thicknessM: 900, bump: 0.25, opacity: 0.85, nearPuffs: false },
  cirrus: { kindId: 5, featureM: 5000, thicknessM: 400, bump: 0, opacity: 0.55, nearPuffs: false },
};

/** Share of the deck's area that is cloud for a METAR cover (the shader's threshold). */
export const DECK_COVERAGE: Record<string, number> = { FEW: 0.14, SCT: 0.36, BKN: 0.68, OVC: 0.97 };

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
