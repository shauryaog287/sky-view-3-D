import { describe, expect, it } from 'vitest';
import { countInView, feedSummary } from './feedNotice';

const box = { minLat: 28, maxLat: 29, minLon: 77, maxLon: 78 };
const at = (lat: number, lon: number) => ({ state: { lat, lon } });
const fetched = [{ id: 'a', ageMs: 2000, count: 0 }];

describe('feed summary', () => {
  it('counts aircraft drawn in the view, including ones the server has stopped sending', () => {
    expect(countInView([at(28.5, 77.5), at(10, 10), at(29.05, 77.5)], box)).toBe(2);
    // A followed flight on an estimated position: the server sent nothing, but one is on screen.
    expect(feedSummary({ aircraft: [], buckets: fetched }, 1)).toEqual({ count: 1, notice: undefined });
  });

  it('says the sky is empty only when nothing is drawn and every cell has been fetched', () => {
    expect(feedSummary({ aircraft: [], buckets: fetched }, 0).notice).toBe('no_aircraft');
    expect(feedSummary({ aircraft: [], buckets: fetched, notice: 'paced' }, 0).notice).toBe('no_aircraft');
    // A cell waiting for its first fetch is not an empty sky.
    expect(feedSummary({ aircraft: [], buckets: [...fetched, { id: 'b', ageMs: -1, count: 0 }], notice: 'paced' }, 0).notice).toBe('paced');
    // Other notices win.
    expect(feedSummary({ aircraft: [], buckets: fetched, notice: 'providers_down' }, 0).notice).toBe('providers_down');
  });

  it('handles a view across the antimeridian', () => {
    expect(countInView([at(0, 179.5), at(0, -179.5), at(0, 0)], { minLat: -1, maxLat: 1, minLon: 179, maxLon: -179 })).toBe(2);
  });
});
