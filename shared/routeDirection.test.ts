import { describe, expect, it } from 'vitest';
import { routeDirection } from './routeDirection';

const BOM = { lat: 19.0887, lon: 72.8679 };
const HKT = { lat: 8.1132, lon: 98.3169 };
const DEL = { lat: 28.5665, lon: 77.1031 };
const BLR = { lat: 13.1979, lon: 77.7063 };

describe('routeDirection', () => {
  it('spots a schedule route listed the wrong way round (landing at the listed origin)', () => {
    // IGO1089 over 15 minutes: descending from the east into Mumbai, listed as BOM → HKT.
    const track = [
      { ts: 0, lat: 19.2378, lon: 73.4701 },
      { ts: 230_000, lat: 19.1049, lon: 73.29 },
      { ts: 700_000, lat: 19.0889, lon: 72.8835 },
      { ts: 840_000, lat: 19.0903, lon: 72.8573 },
    ];
    expect(routeDirection(BOM, HKT, track)).toBe('reversed');
    expect(routeDirection(HKT, BOM, track)).toBe('forward');
  });

  it('confirms a cruising flight closing on its destination', () => {
    const track = [
      { ts: 0, lat: 26.0, lon: 77.2 },
      { ts: 600_000, lat: 24.9, lon: 77.3 },
    ];
    expect(routeDirection(DEL, BLR, track)).toBe('forward');
    expect(routeDirection(BLR, DEL, track)).toBe('reversed');
  });

  it('counts a departure turning out away from both airports as forward', () => {
    // Off Mumbai westbound over the sea before turning east for Phuket.
    const track = [
      { ts: 0, lat: 19.09, lon: 72.86 },
      { ts: 240_000, lat: 19.1, lon: 72.55 },
    ];
    expect(routeDirection(BOM, HKT, track)).toBe('forward');
    // The same movement says nothing when the listed origin is the far end.
    expect(routeDirection(HKT, BOM, track)).toBeUndefined();
  });

  it('stays undecided for parked aircraft, single fixes and missing coordinates', () => {
    const parked = [
      { ts: 0, lat: 19.0903, lon: 72.8573 },
      { ts: 600_000, lat: 19.0905, lon: 72.8575 },
    ];
    expect(routeDirection(BOM, HKT, parked)).toBeUndefined();
    expect(routeDirection(BOM, HKT, parked.slice(0, 1))).toBeUndefined();
    expect(routeDirection({ lat: 19 }, HKT, parked)).toBeUndefined();
    expect(routeDirection(undefined, HKT, parked)).toBeUndefined();
  });

  it('does not depend on the order the fixes arrive in', () => {
    const track = [
      { ts: 600_000, lat: 24.9, lon: 77.3 },
      { ts: 0, lat: 26.0, lon: 77.2 },
    ];
    expect(routeDirection(DEL, BLR, track)).toBe('forward');
  });
});
