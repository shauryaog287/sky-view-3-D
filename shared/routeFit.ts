import { bearingDeg, haversineM } from './geo';

interface Place {
  lat?: number;
  lon?: number;
}

export interface RouteFix {
  lat: number;
  lon: number;
  /** Degrees true; the direction the aircraft is moving. */
  heading?: number;
  gsKt?: number;
  onGround?: boolean;
}

/** A real flight's path is at most this much longer than the great circle, plus room for vectors near airports. */
const DETOUR_FACTOR = 1.3;
const DETOUR_SLACK_KM = 100;
/** Pointing this far away from the destination in cruise means the aircraft is not flying this route. */
const MAX_OFF_COURSE_DEG = 75;
/**
 * Seen from the origin, a departed flight lies roughly towards the destination. More than this far round means it is
 * on the wrong side of the origin (an aircraft arriving there, listed as leaving). Generous, because real routes
 * bend a lot: Delhi to Europe goes out south-west over Gujarat around closed airspace, ~100° off.
 */
const MAX_BEHIND_DEG = 120;
/** Departure and arrival procedures can point anywhere; judge the heading only between these distances. */
const CLEAR_OF_ORIGIN_KM = 100;
const CLEAR_OF_DEST_KM = 150;

/**
 * Whether an aircraft fits a schedule route looked up by its callsign.
 *
 * Callsign routes (adsbdb) are crowd-sourced, and the callsign an aircraft broadcasts can be left over from an
 * earlier flight when the crew does not change it. Then a plane is shown as, say, the morning's Mumbai → Lucknow
 * flight while it flies something else in the evening. A route is only trusted while the aircraft is somewhere
 * along it and, once clear of the airports, pointed at the destination.
 * Returns undefined when it cannot be judged (missing coordinates, or the airports are next to each other).
 */
export function routeFit(origin: Place | undefined, destination: Place | undefined, fix: RouteFix): 'fits' | 'off_route' | undefined {
  if (origin?.lat === undefined || origin.lon === undefined || destination?.lat === undefined || destination.lon === undefined) return undefined;
  const km = (lat1: number, lon1: number, lat2: number, lon2: number) => haversineM(lat1, lon1, lat2, lon2) / 1000;
  const total = km(origin.lat, origin.lon, destination.lat, destination.lon);
  if (total < 20) return undefined;
  const flown = km(origin.lat, origin.lon, fix.lat, fix.lon);
  const togo = km(fix.lat, fix.lon, destination.lat, destination.lon);
  if (flown + togo > total * DETOUR_FACTOR + DETOUR_SLACK_KM) return 'off_route';
  const apart = (a: number, b: number) => Math.abs(((a - b + 540) % 360) - 180);
  if (flown > CLEAR_OF_ORIGIN_KM && apart(bearingDeg(origin.lat, origin.lon, destination.lat, destination.lon), bearingDeg(origin.lat, origin.lon, fix.lat, fix.lon)) > MAX_BEHIND_DEG) {
    return 'off_route';
  }
  if (togo > CLEAR_OF_DEST_KM && apart(bearingDeg(destination.lat, destination.lon, origin.lat, origin.lon), bearingDeg(destination.lat, destination.lon, fix.lat, fix.lon)) > MAX_BEHIND_DEG) {
    return 'off_route';
  }
  const cruising = !fix.onGround && (fix.gsKt ?? 0) > 100 && fix.heading !== undefined && Number.isFinite(fix.heading);
  if (cruising && flown > CLEAR_OF_ORIGIN_KM && togo > CLEAR_OF_DEST_KM) {
    const toDest = bearingDeg(fix.lat, fix.lon, destination.lat, destination.lon);
    if (apart(fix.heading!, toDest) > MAX_OFF_COURSE_DEG) return 'off_route';
  }
  return 'fits';
}
