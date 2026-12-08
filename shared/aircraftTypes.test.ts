import { describe, expect, it } from 'vitest';
import { isNonAircraft } from './aircraftTypes';

describe('non-aircraft transponders', () => {
  it('drops airport vehicles, beacons and towers', () => {
    expect(isNonAircraft({ type: 'TWR' })).toBe(true);
    expect(isNonAircraft({ type: 'gnd' })).toBe(true);
    expect(isNonAircraft({ category: 'C1' })).toBe(true); // surface emergency vehicle
    expect(isNonAircraft({ category: 'C2' })).toBe(true); // surface service vehicle
    expect(isNonAircraft({ category: 'C3', type: 'A320' })).toBe(true); // fixed obstacle, whatever its type field says
  });
  it('keeps aircraft, gliders, balloons and drones', () => {
    expect(isNonAircraft({ type: 'A20N', category: 'A3' })).toBe(false);
    expect(isNonAircraft({})).toBe(false);
    expect(isNonAircraft({ category: 'B1' })).toBe(false);
    expect(isNonAircraft({ category: 'B2' })).toBe(false);
    expect(isNonAircraft({ category: 'B6' })).toBe(false);
    expect(isNonAircraft({ category: 'C0' })).toBe(false);
  });
});
