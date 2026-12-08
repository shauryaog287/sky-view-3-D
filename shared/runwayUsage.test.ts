import { describe, expect, it } from 'vitest';
import { AirportIndex, type CompactAirportFile } from './airports';
import { destinationPoint } from './geo';
import { RunwayUsage, isEstablished, referenceAirport } from './runwayUsage';
import airportsJson from '../data/airports.json';

const index = AirportIndex.fromCompact(airportsJson as unknown as CompactAirportFile);
const DEL = index.get('VIDP')!;
const end = (ident: string) => DEL.runways.flatMap((r) => [r.le, r.he]).find((e) => e.ident === ident)!;
const T = 1_800_000_000_000;
const west = destinationPoint(DEL.lat, DEL.lon, 270, 60_000);
const east = destinationPoint(DEL.lat, DEL.lon, 90, 60_000);

describe('runway in use', () => {
  it('without information, arrivals get the straight-in end facing them', () => {
    const u = new RunwayUsage();
    const a = u.assign(DEL, 'arr', T, { from: west })!;
    expect(a.source).toBe('geometry');
    expect(Math.abs(a.end.hdg - 100)).toBeLessThan(30); // eastbound: 09 / 10 / 11L / 11R
    expect(u.assign(DEL, 'arr', T, { from: east })!.end.hdg).toBeGreaterThan(250);
    expect(u.assign(DEL, 'dep', T)).toBeUndefined();
  });

  it('learns the runway arrivals are actually using', () => {
    const u = new RunwayUsage();
    for (const [i, hex] of ['a1', 'a2', 'a3'].entries()) u.record(DEL, hex, end('29L'), 'arr', T - i * 120_000);
    const a = u.assign(DEL, 'arr', T, { from: west })!; // even an aircraft coming from the west is sequenced onto 29L
    expect(a.source).toBe('traffic');
    expect(a.end.ident).toBe('29L');
  });

  it('uses departures to infer the flow direction for arrivals, and vice versa', () => {
    const u = new RunwayUsage();
    u.record(DEL, 'd1', end('29R'), 'dep', T - 60_000);
    const a = u.assign(DEL, 'arr', T, { from: west })!;
    expect(a.source).toBe('traffic');
    expect(a.end.hdg).toBeGreaterThan(250);
    const d = new RunwayUsage();
    d.record(DEL, 'x1', end('10'), 'arr', T - 60_000);
    expect(d.assign(DEL, 'dep', T)!.end.hdg).toBeLessThan(130);
  });

  it('the exact learned departure runway wins', () => {
    const u = new RunwayUsage();
    u.record(DEL, 'd1', end('28'), 'dep', T - 30_000);
    u.record(DEL, 'd2', end('28'), 'dep', T - 90_000);
    expect(u.assign(DEL, 'dep', T)!.end.ident).toBe('28');
  });

  it('falls back to the headwind runway, and forgets old traffic', () => {
    const u = new RunwayUsage();
    u.record(DEL, 'old', end('11R'), 'arr', T - 3 * 3_600_000);
    const a = u.assign(DEL, 'arr', T, { from: east, wind: { dir: 280, kt: 12 } })!;
    expect(a.source).toBe('wind');
    expect(a.end.hdg).toBeGreaterThan(250);
  });

  it('keeps an arrival on its destination when it crosses a city airfield on the way in', () => {
    // Over Safdarjung (VIDD, runway 12/30) on a 285° track towards Delhi 28: loosely "aligned" with VIDD 30.
    const VIDD = index.get('VIDD')!;
    const rw = VIDD.runways[0];
    const m = { airport: VIDD, runway: rw, end: rw.he, far: rw.le, distToEndM: 900, alongM: -900, crossM: 750, headingDiff: 20, onRunway: false };
    const over = { lat: VIDD.lat, lon: VIDD.lon };
    // Route known: the destination wins and the VIDD match is dropped.
    expect(referenceAirport(index, over, 'descent', m, { origin: 'BOM', destination: 'VIDP' })).toEqual({ airport: DEL, match: undefined });
    // Route unknown: the large airport 11 km away beats the medium airfield underneath.
    expect(referenceAirport(index, over, 'descent', m).airport?.ident).toBe('VIDP');
    // Really lined up on VIDD 30 with no route: that is where it is landing.
    const lined = { ...m, crossM: 40, headingDiff: 3 };
    expect(referenceAirport(index, over, 'approach', lined)).toEqual({ airport: VIDD, match: lined });
    // Standing at an airfield: that airfield.
    expect(referenceAirport(index, { lat: rw.le.lat, lon: rw.le.lon }, 'ground', undefined).airport?.ident).toBe('VIDD');
    // A departure uses its origin, not its destination.
    expect(referenceAirport(index, west, 'climb', undefined, { origin: 'DEL', destination: 'BOM' }).airport?.ident).toBe('VIDP');
  });

  it('does not land a Delhi arrival at Safdarjung just because it is lined up with it far above', () => {
    // IGO344Y: descending through 6,200 ft into Delhi with no route known, on the extended centreline of VIDD 30.
    const VIDD = index.get('VIDD')!;
    const rw = VIDD.runways[0];
    const lenM = rw.lengthFt * 0.3048;
    const lined = { airport: VIDD, runway: rw, end: rw.he, far: rw.le, distToEndM: 12_000, alongM: -12_000, crossM: 40, headingDiff: 3, onRunway: false };
    const over = { lat: VIDD.lat, lon: VIDD.lon };
    // 12 km out a 3° glide path is ~2,060 ft: 5,500 ft above the field is a Delhi arrival passing over.
    expect(isEstablished(lined, 5500)).toBe(false);
    expect(referenceAirport(index, over, 'descent', lined, undefined, 5500).airport?.ident).toBe('VIDP');
    // On the glide path (or a little high), it is landing at VIDD.
    expect(isEstablished(lined, 2100)).toBe(true);
    expect(isEstablished(lined, 2900)).toBe(true);
    expect(referenceAirport(index, over, 'approach', lined, undefined, 2100).airport?.ident).toBe('VIDD');
    // Close in: 1,650 ft right over the threshold is Delhi's glide path, not Safdarjung's (~150 ft there).
    const close = { ...lined, distToEndM: 900, alongM: -900 };
    expect(isEstablished(close, 1650)).toBe(false);
    expect(isEstablished(close, 300)).toBe(true);
    // Over the runway and past its far end: a climb-out fits, a high overflight does not.
    const past = { ...lined, distToEndM: lenM + 3000, alongM: lenM + 3000 };
    expect(isEstablished(past, 2500)).toBe(true);
    expect(isEstablished(past, 6000)).toBe(false);
    expect(isEstablished({ ...lined, alongM: lenM / 2, onRunway: true }, 3000)).toBe(false);
    // 45 km north-east of Delhi, descending with no route: Delhi, not the medium airfield 37 km away.
    const ne = destinationPoint(DEL.lat, DEL.lon, 60, 45_000);
    expect(referenceAirport(index, ne, 'descent', undefined).airport?.ident).toBe('VIDP');
    // Unknown height (on the ground, or no altitude): alignment alone decides, as before.
    expect(isEstablished({ ...lined, alongM: lenM / 2, onRunway: true })).toBe(true);
    expect(isEstablished(lined)).toBe(true);
  });

  it('picks the parallel runway the aircraft is actually lined up with', () => {
    const u = new RunwayUsage();
    u.record(DEL, 'a1', end('29L'), 'arr', T - 60_000);
    const thr = end('29R');
    // 10 km out on the extended centreline of 29R (approach from the east: opposite of the landing heading).
    const onFinal = destinationPoint(thr.lat, thr.lon, thr.hdg + 180, 10_000);
    expect(u.assign(DEL, 'arr', T, { from: onFinal })!.end.ident).toBe('29R');
  });
});
