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
