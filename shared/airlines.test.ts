import { describe, expect, it } from 'vitest';
import { fleetTypeFromCallsign, flightNumberFromCallsign } from './airlines';
import { modelClassFor } from './aircraftTypes';
import { modelIdFor } from './aircraftModels';

describe('fleetTypeFromCallsign', () => {
  it("uses the airline's main type when a flight's own type is unknown", () => {
    expect(fleetTypeFromCallsign('IGO2134')).toBe('A20N');
    expect(fleetTypeFromCallsign('AKJ625V')).toBe('B38M');
    expect(fleetTypeFromCallsign('axb1567')).toBe('B38M');
  });

  it("draws IndiGo's 7000-series flights as its ATR 72s", () => {
    expect(fleetTypeFromCallsign('IGO7024')).toBe('AT76');
    expect(modelClassFor(fleetTypeFromCallsign('IGO7585'))).toBe('turboprop');
    // Other IndiGo callsigns, including alphanumeric ones, stay on the A320neo family.
    expect(fleetTypeFromCallsign('IGO70')).toBe('A20N');
    expect(fleetTypeFromCallsign('IGO38FC')).toBe('A20N');
  });

  it('makes no guess for mixed fleets, registrations and unknown airlines', () => {
    expect(fleetTypeFromCallsign('AIC218')).toBeUndefined();
    expect(fleetTypeFromCallsign('VTOXL')).toBeUndefined();
    expect(fleetTypeFromCallsign('ZZZ123')).toBeUndefined();
    expect(fleetTypeFromCallsign(undefined)).toBeUndefined();
  });

  it('only names types that have a model of their own', () => {
    for (const cs of ['IGO1', 'IGO7001', 'AXB1', 'SEJ1', 'AKJ1', 'IAD1', 'LLR1', 'SDG1', 'FBL1', 'FLB1', 'UAE1', 'FDB1', 'ABY1']) {
      const t = fleetTypeFromCallsign(cs)!;
      expect(modelIdFor(t, modelClassFor(t)), cs).not.toBe(modelIdFor(undefined, 'generic'));
    }
  });

  it('leaves flight numbers alone', () => {
    expect(flightNumberFromCallsign('IGO7024')).toBe('6E 7024');
  });
});
