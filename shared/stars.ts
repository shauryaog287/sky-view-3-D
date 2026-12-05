/**
 * The night sky from a real star catalogue (the Yale Bright Star Catalogue: every star to about magnitude 6.5, what
 * the eye sees on a dark night). Pure helpers: parsing the catalogue, star colour from its B−V colour index, how big
 * and bright to draw each star, and how many stars show for the sun, the height and the haze.
 */

/** One star: right ascension and declination (degrees, J2000), visual magnitude, B−V colour index. */
export type Star = [ra: number, dec: number, mag: number, bv: number];

/**
 * One line of the BSC5 catalogue (CDS V/50 catalog, fixed columns, see its ReadMe). Returns undefined for the few
 * entries without a position (novae and non-stellar objects that were withdrawn).
 */
export function parseBsc5Line(line: string): Star | undefined {
  const col = (a: number, b: number) => line.slice(a - 1, b).trim();
  const raH = col(76, 77);
  const vmag = col(103, 107);
  if (!raH || !vmag) return undefined;
  const ra = (Number(raH) + Number(col(78, 79)) / 60 + Number(col(80, 83)) / 3600) * 15;
  const sign = col(84, 84) === '-' ? -1 : 1;
  const dec = sign * (Number(col(85, 86)) + Number(col(87, 88)) / 60 + Number(col(89, 90)) / 3600);
  const mag = Number(vmag);
  const bvText = col(110, 114);
  const bv = bvText ? Number(bvText) : 0.6;
  if (![ra, dec, mag, bv].every(Number.isFinite)) return undefined;
  return [round(ra, 4), round(dec, 4), round(mag, 2), round(bv, 2)];
}

const round = (v: number, d: number) => Math.round(v * 10 ** d) / 10 ** d;

/** Surface temperature (K) from B−V (Ballesteros 2012). */
export function bvToKelvin(bv: number): number {
  const b = Math.min(2, Math.max(-0.4, bv));
  return 4600 * (1 / (0.92 * b + 1.7) + 1 / (0.92 * b + 0.62));
}

/** Colour of a black body as the eye sees it, 0–1 (Tanner Helland's fit), softened: stars look nearly white. */
export function kelvinToRgb(k: number): [number, number, number] {
  const t = k / 100;
  const r = t <= 66 ? 255 : 329.698727446 * Math.pow(t - 60, -0.1332047592);
  const g = t <= 66 ? 99.4708025861 * Math.log(t) - 161.1195681661 : 288.1221695283 * Math.pow(t - 60, -0.0755148492);
  const b = t >= 66 ? 255 : t <= 19 ? 0 : 138.5177312231 * Math.log(t - 10) - 305.0447927307;
  const c = (v: number) => Math.min(1, Math.max(0, v / 255));
  // Faint light is seen by rods, which have no colour: blend 45% toward white.
  return [c(r), c(g), c(b)].map((v) => 0.55 * v + 0.45) as [number, number, number];
}

/**
 * Faintest magnitude that shows: 6.3 on a dark night, fewer stars through haze, in twilight and near the
 * city lights of the ground; more above the haze (in the cockpit at cruise) and from space.
 */
export function limitingMagnitude(sunElevDeg: number, cameraHeightM: number, visibilityM: number): number {
  // Twilight: the brightest stars appear just after sunset, the full sky after astronomical twilight (−17°).
  // Above the atmosphere the sky is black whatever the sun does.
  const space = Math.min(1, Math.max(0, (cameraHeightM - 60_000) / 140_000));
  const dark = Math.max(space, Math.min(1, Math.max(0, (-sunElevDeg - 1) / 16)));
  const above = Math.min(1, Math.max(0, cameraHeightM / 9000));
  const haze = visibilityM < 10_000 ? (1 - above) * (2.5 * (1 - visibilityM / 10_000)) : 0;
  const glow = (1 - above) * 0.8; // light pollution near the ground
  return -1.5 + dark * (7.8 - glow + above * 0.5) - haze;
}

/** Pixel size and opacity of a star of a magnitude, for a limiting magnitude. */
export function starLook(mag: number, limit: number): { size: number; alpha: number } {
  if (mag > limit) return { size: 0, alpha: 0 };
  // Brightness relative to the faintest visible star, in decades: the eye sees each tenfold step as about the same
  // step up, so faint stars are pinpricks and the brightest few stand out clearly.
  const decades = 0.4 * (limit - mag);
  return { size: Math.min(6, 1.3 + 1.1 * decades), alpha: Math.min(1, 0.34 + 0.3 * decades) };
}
