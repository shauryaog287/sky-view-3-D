import { describe, expect, it } from 'vitest';
import { bvToKelvin, kelvinToRgb, limitingMagnitude, parseBsc5Line, starLook } from './stars';

/** A BSC5 line laid out by its columns (1-based, as in the catalogue's ReadMe). */
function line(fields: [number, string][]): string {
  const a = Array(200).fill(' ');
  for (const [col, text] of fields) for (let i = 0; i < text.length; i++) a[col - 1 + i] = text[i];
  return a.join('');
}

describe('stars', () => {
  it('reads position, magnitude and colour from a catalogue line', () => {
    // Sirius: RA 06 45 08.9, Dec −16 42 58, V −1.46, B−V 0.00.
    const s = parseBsc5Line(line([[1, '2491'], [76, '06'], [78, '45'], [80, '08.9'], [84, '-'], [85, '16'], [87, '42'], [89, '58'], [103, '-1.46'], [110, ' 0.00']]));
    expect(s?.[0]).toBeCloseTo(101.287, 2);
    expect(s?.[1]).toBeCloseTo(-16.716, 2);
    expect(s?.[2]).toBe(-1.46);
    expect(s?.[3]).toBe(0);
    expect(parseBsc5Line(line([[1, '92']]))).toBeUndefined();
  });
  it('colours hot stars blue-white and cool stars orange', () => {
    expect(bvToKelvin(0)).toBeGreaterThan(9000);
    expect(bvToKelvin(1.5)).toBeLessThan(4000);
    const [r, , b] = kelvinToRgb(bvToKelvin(1.8)); // Betelgeuse
    expect(r).toBeGreaterThan(b);
    const [r2, , b2] = kelvinToRgb(bvToKelvin(-0.2)); // Rigel
    expect(b2).toBeGreaterThanOrEqual(r2);
  });
  it('shows no stars by day, a few at dusk and all of them on a dark night', () => {
    expect(limitingMagnitude(20, 0, 20_000)).toBeLessThan(-1.46);
    expect(limitingMagnitude(-6, 0, 20_000)).toBeGreaterThan(0);
    expect(limitingMagnitude(-6, 0, 20_000)).toBeLessThan(2);
    expect(limitingMagnitude(-30, 0, 20_000)).toBeGreaterThan(5);
    expect(limitingMagnitude(-30, 11_000, 20_000)).toBeGreaterThan(limitingMagnitude(-30, 0, 20_000));
    expect(limitingMagnitude(-30, 0, 3000)).toBeLessThan(limitingMagnitude(-30, 0, 20_000));
    expect(limitingMagnitude(20, 400_000, 20_000)).toBeGreaterThan(6);
  });
  it('draws brighter stars bigger', () => {
    expect(starLook(7, 6).size).toBe(0);
    expect(starLook(-1.46, 6).size).toBeGreaterThan(starLook(5.5, 6).size);
    expect(starLook(5.9, 6).size).toBeGreaterThanOrEqual(1);
  });
});
