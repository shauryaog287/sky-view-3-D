import type { AircraftState, ProviderId } from '../../../shared/types';
import type { BBox } from '../../../shared/geo';

export type ProviderQuery =
  | { kind: 'point'; lat: number; lon: number; radiusNm: number }
  | { kind: 'bbox'; bbox: BBox }
  | { kind: 'callsign'; callsign: string }
  | { kind: 'hex'; hex: string }
  | { kind: 'reg'; reg: string };

export interface ProviderAdapter {
  readonly id: ProviderId;
  readonly label: string;
  /** Token bucket parameters for this provider's upstream limit. */
  readonly limits: { capacity: number; refillPerSec: number };
  /** Whether the provider's terms allow use in a paid product. Community feeds do not. */
  readonly commercialUseAllowed: boolean;
  readonly attribution: string;
  supports(kind: ProviderQuery['kind']): boolean;
  /** Token cost of a query (OpenSky charges more credits for bigger areas). */
  cost(q: ProviderQuery): number;
  fetch(q: ProviderQuery, signal?: AbortSignal): Promise<AircraftState[]>;
  /**
   * What is left of a daily quota, as the provider last reported it (in the same units as `cost`). Free feeds cap
   * requests per day; FlightService paces itself from this so the quota lasts instead of running dry by mid-morning.
   */
  readonly quota?: ProviderQuota;
}

export interface ProviderQuota {
  remaining: number;
  /** Epoch ms when the quota window starts over. */
  resetAt: number;
}

export class ProviderError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}

export type FetchLike = (input: string | Request, init?: RequestInit) => Promise<Response>;

export function retryAfterMs(res: Response): number | undefined {
  const h = res.headers.get('retry-after');
  if (!h) return undefined;
  const s = Number(h);
  if (Number.isFinite(s)) return s * 1000;
  const d = Date.parse(h);
  return Number.isFinite(d) ? Math.max(0, d - Date.now()) : undefined;
}

/**
 * Quota from IETF-style rate-limit headers (adsb.lol: `x-ratelimit-remaining: 436`, `x-ratelimit-reset: 61353`, the
 * reset being seconds from now). Undefined when the response does not carry them.
 */
export function rateLimitQuota(res: Response, now = Date.now()): ProviderQuota | undefined {
  const remaining = parseFloat(res.headers.get('x-ratelimit-remaining') ?? '');
  const reset = parseFloat(res.headers.get('x-ratelimit-reset') ?? '');
  if (!Number.isFinite(remaining) || !Number.isFinite(reset)) return undefined;
  return { remaining: Math.max(0, remaining), resetAt: now + Math.max(0, reset) * 1000 };
}

/** Start of the next UTC day: when daily provider quotas (OpenSky, adsb.lol) reset. */
export function nextUtcMidnight(now: number): number {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
}

export const USER_AGENT = 'SkyView3D/0.1 (+https://github.com/shauryaog287/sky-view-3-D)';

/** Workers' global fetch must be called unbound; storing `fetch` on an object breaks it ("Illegal invocation"). */
export const globalFetch: FetchLike = (input, init) => fetch(input, init);
