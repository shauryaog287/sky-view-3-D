/**
 * Fog and haze for a reported visibility.
 *
 * Haze lies in the lowest kilometre or two over the place that reported it. From inside it, everything fades with
 * distance; from above, a line of sight only crosses that thin layer however far away the camera is. And it is one
 * place's weather: seen from space it must not veil the whole Earth.
 */
import { cloudFadeForHeight } from './clouds';

/** Reported visibility from which the air counts as clear. */
export const CLEAR_VISIBILITY_M = 15_000;
/** On the free map, the most of the ground that haze may hide once the camera is above it. */
export const MAP_MAX_HAZE = 0.4;

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

/** How much of a line of sight runs through the haze, for a camera height above the ground (1: all of it). */
function shareInHaze(cameraAglM: number): number {
  const above = 0.06 * Math.min(1, 5000 / Math.max(1, cameraAglM));
  return clamp(1 - (cameraAglM - 1200) / 3500, above, 1);
}

export interface Haze {
  /** Extinction per metre of the line of sight. 0: no haze to draw. */
  density: number;
  /** Most that haze may cover of anything (0..1). */
  max: number;
  /** How much it covers the open sky. */
  sky: number;
}

/** @param map how much the free map is shown rather than the view from or of a followed plane (0..1). */
export function hazeFor(visibilityM: number, cameraAglM: number, map: number): Haze {
  const near = cloudFadeForHeight(cameraAglM);
  if (visibilityM >= CLEAR_VISIBILITY_M || near <= 0) return { density: 0, max: 0, sky: 0 };
  const share = shareInHaze(cameraAglM);
  const above = clamp((cameraAglM - 1200) / 3300, 0, 1) * map;
  return {
    density: (3 / Math.max(150, visibilityM)) * share,
    max: (0.96 + (MAP_MAX_HAZE - 0.96) * above) * near,
    sky: clamp((1 - visibilityM / 8000) * share, 0, 0.75) * near,
  };
}
