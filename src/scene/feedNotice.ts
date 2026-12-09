import { inBBox, type BBox } from '../../shared/geo';
import type { RegionNotice, RegionResponse } from '../../shared/types';

/**
 * Aircraft the client is drawing inside the polled box. This includes flights the server has stopped sending: their
 * last report is older than its 90 s cut-off (common where receivers are sparse), but the client keeps flying them on
 * estimated positions until they are pruned, and a followed flight is kept for minutes.
 */
export function countInView(aircraft: Iterable<{ state: { lat: number; lon: number } }>, box: BBox, marginDeg = 0.1): number {
  const padded: BBox = { minLat: box.minLat - marginDeg, maxLat: box.maxLat + marginDeg, minLon: box.minLon - marginDeg, maxLon: box.maxLon + marginDeg };
  let n = 0;
  for (const a of aircraft) if (inBBox(padded, a.state.lat, a.state.lon)) n++;
  return n;
}

/**
 * The flight count for the badge and the notice for the banner. "No aircraft reported here" only when nothing is drawn
 * in the view and every map cell under it has actually been fetched: a cell still waiting for its first fetch (paced
 * free quotas reach new cells one at a time) is not evidence of an empty sky.
 */
export function feedSummary(res: Pick<RegionResponse, 'aircraft' | 'buckets' | 'notice'>, drawnInView: number): { count: number; notice?: RegionNotice | 'no_aircraft' } {
  const count = Math.max(res.aircraft.length, drawnInView);
  const waiting = res.buckets.some((b) => b.ageMs < 0);
  const quiet = !res.notice || res.notice === 'paced';
  return { count, notice: count === 0 && quiet && !waiting ? 'no_aircraft' : res.notice };
}
