import { haversineM } from './geo';

interface Place {
  lat?: number;
  lon?: number;
}
interface Fix {
  ts: number;
  lat: number;
  lon: number;
}

/** Movement smaller than this (km) between the first and last fix says nothing about direction. */
const MIN_MOVE_KM = 15;

/**
 * Which way an aircraft is really flying a schedule route, judged from where it has been.
 *
 * Callsign routes (adsbdb) are crowd-sourced and are sometimes listed the wrong way round, e.g. a flight
 * landing in Mumbai shown as "Mumbai → Phuket". Over the recent track, a forward flight closes on the
 * destination and/or leaves the origin; a reversed one closes on the listed origin while leaving the
 * destination. Returns undefined when the track does not settle it (parked, short, or flying across the line).
 */
export function routeDirection(origin: Place | undefined, destination: Place | undefined, track: Fix[]): 'forward' | 'reversed' | undefined {
  if (origin?.lat === undefined || origin.lon === undefined || destination?.lat === undefined || destination.lon === undefined) return undefined;
  if (track.length < 2) return undefined;
  const pts = [...track].sort((a, b) => a.ts - b.ts);
  const first = pts[0]!;
  const last = pts[pts.length - 1]!;
  const km = (p: Fix, q: Place) => haversineM(p.lat, p.lon, q.lat!, q.lon!) / 1000;
  const toOrigin = km(last, origin) - km(first, origin);
  const toDest = km(last, destination) - km(first, destination);
  const closingOrigin = toOrigin < -MIN_MOVE_KM;
  const closingDest = toDest < -MIN_MOVE_KM;
  if (closingOrigin && !closingDest && toDest > 0) return 'reversed';
  if (closingDest && !closingOrigin && toOrigin > 0) return 'forward';
  // Climbing out away from both (an initial heading off the line): leaving the origin is enough to say forward.
  if (toOrigin > MIN_MOVE_KM && toDest > -MIN_MOVE_KM && km(first, origin) < km(first, destination)) return 'forward';
  return undefined;
}
