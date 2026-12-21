/**
 * Keeps the Earth on screen when the free map is zoomed out.
 *
 * The wheel moves the camera straight back along its line of sight, so a view that was tilted near the ground (as after
 * leaving a followed plane) stays tilted, and from a few thousand kilometres up it looks past the Earth into space. So
 * the higher the camera, the closer to the middle of the Earth it has to look.
 */
const EARTH_RADIUS_M = 6_371_000;

/** Below this height any tilt goes. */
const FREE_BELOW_M = 100_000;
/** From here on, no further than just past the horizon. */
const HORIZON_FROM_M = 300_000;
/** From here on, the middle of the Earth stays near the middle of the view. */
const CENTRED_FROM_M = 3_000_000;

const smooth = (e0: number, e1: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
};

/** How big the Earth looks from a height: the angle (radians) from its middle to its edge. */
export function earthEdgeRad(cameraHeightM: number): number {
  return Math.asin(EARTH_RADIUS_M / (EARTH_RADIUS_M + Math.max(0, cameraHeightM)));
}

/**
 * How far away the ground is along a line of sight that points `off` radians away from the Earth's middle, for a camera
 * and a ground at these distances from it. Undefined when the line misses the Earth.
 */
export function distanceToSphere(off: number, cameraR: number, groundR: number): number | undefined {
  const half = groundR * groundR - (cameraR * Math.sin(off)) ** 2;
  if (half < 0) return undefined;
  const t = cameraR * Math.cos(off) - Math.sqrt(half);
  return t >= 0 ? t : undefined;
}

/** Furthest the line of sight may point away from the Earth's middle (radians) for a camera height. */
export function maxOffCentreRad(cameraHeightM: number): number {
  const edge = earthEdgeRad(cameraHeightM);
  const high = edge * (1.25 - 0.9 * smooth(HORIZON_FROM_M, CENTRED_FROM_M, cameraHeightM));
  return Math.PI + (high - Math.PI) * smooth(FREE_BELOW_M, HORIZON_FROM_M, cameraHeightM);
}
