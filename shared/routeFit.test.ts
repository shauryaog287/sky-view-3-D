import { describe, expect, it } from 'vitest';
import { routeFit } from './routeFit';

const BOM = { lat: 19.0887, lon: 72.8679 };
const DXB = { lat: 25.2528, lon: 55.3644 };
const LKO = { lat: 26.7606, lon: 80.8893 };
const DEL = { lat: 28.5562, lon: 77.1 };
const LHR = { lat: 51.47, lon: -0.4543 };

describe('routeFit', () => {
  it('trusts a route the aircraft is flying', () => {
    expect(routeFit(BOM, LKO, { lat: 22.95, lon: 76.9, heading: 45, gsKt: 450 })).toBe('fits');
    expect(routeFit(DEL, BOM, { lat: 23.8, lon: 75.0, heading: 212, gsKt: 460 })).toBe('fits');
    // Delhi to London around closed airspace: out south-west over Gujarat, far off the great circle.
    expect(routeFit(DEL, LHR, { lat: 23.0, lon: 72.6, heading: 265, gsKt: 480 })).toBe('fits');
  });

  it('rejects a route when the aircraft is on the far side of the origin, flying into it', () => {
    // Listed Mumbai → Dubai, but 200 km east of Mumbai heading west for a landing there: in line with Dubai.
    expect(routeFit(BOM, DXB, { lat: 19.6, lon: 74.8, heading: 285, gsKt: 380 })).toBe('off_route');
  });

  it('rejects a route when the aircraft heads somewhere else (callsign left over from another flight)', () => {
    // Listed Mumbai → Dubai, but ~190 km out of Mumbai heading north-east, towards Lucknow.
    expect(routeFit(BOM, DXB, { lat: 20.3, lon: 74.2, heading: 45, gsKt: 440 })).toBe('off_route');
  });

  it('rejects a route the aircraft is nowhere near', () => {
    expect(routeFit(BOM, DXB, { lat: 26, lon: 80, heading: 270, gsKt: 450 })).toBe('off_route');
  });

  it('leaves departures, arrivals and parked aircraft alone', () => {
    expect(routeFit(BOM, DXB, { lat: BOM.lat, lon: BOM.lon, heading: 90, gsKt: 0, onGround: true })).toBe('fits');
    // Vectored downwind 60 km from Mumbai, pointing away from it.
    expect(routeFit(DEL, BOM, { lat: 19.6, lon: 72.95, heading: 0, gsKt: 220 })).toBe('fits');
    // Just after take-off, still turning onto course.
    expect(routeFit(BOM, LKO, { lat: 19.3, lon: 72.6, heading: 270, gsKt: 250 })).toBe('fits');
  });

  it('cannot judge without coordinates', () => {
    expect(routeFit({}, DXB, { lat: 20, lon: 73 })).toBeUndefined();
    expect(routeFit(BOM, undefined, { lat: 20, lon: 73 })).toBeUndefined();
  });
});
