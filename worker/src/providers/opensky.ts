import type { AircraftState } from '../../../shared/types';
import type { BBox } from '../../../shared/geo';
import { NM_TO_M, M_TO_FT, MS_TO_KT } from '../../../shared/geo';
import { globalFetch, ProviderError, retryAfterMs, USER_AGENT, type FetchLike, type ProviderAdapter, type ProviderQuery, type ProviderQuota, nextUtcMidnight } from './types';

const TOKEN_URL = 'https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token';
const API = 'https://opensky-network.org/api';
/**
 * How long to leave OpenSky alone when it cannot be reached at all. From Cloudflare's network its login server can
 * time out (HTTP 522) for long stretches; retrying every minute held up an answer each time.
 */
export const OPENSKY_UNREACHABLE_BACKOFF_MS = 5 * 60_000;
/** Timeouts (HTTP 52x from Cloudflare, or no answer at all) mean "unreachable", not a bad request. */
const unreachable = (status: number) => status >= 520 && status <= 527;

const CATEGORY: Record<number, string> = { 2: 'A1', 3: 'A2', 4: 'A3', 5: 'A4', 6: 'A5', 7: 'A6', 8: 'A7', 9: 'B1', 10: 'B2', 11: 'B3', 12: 'B4', 14: 'B6', 15: 'B7' };

type StateVector = [
  string, string | null, string, number | null, number, number | null, number | null, number | null, boolean,
  number | null, number | null, number | null, unknown, number | null, string | null, boolean, number, number?,
];

/**
 * OpenSky Network REST API, with OAuth2 client-credentials when a (free) account is configured, anonymous otherwise.
 * Credit-based limits: a /states/all call costs 1–4 credits depending on the bbox area. Per day: anonymous 400,
 * free account 4,000, active feeders 8,000. Non-commercial use only.
 * Supports bbox (great for zoomed-out views) and hex. Callsign search is not offered by the API.
 */
export class OpenSkyProvider implements ProviderAdapter {
  readonly id = 'opensky' as const;
  readonly label = 'OpenSky Network';
  readonly commercialUseAllowed = false;
  readonly attribution = 'The OpenSky Network, https://opensky-network.org';
  readonly limits: { capacity: number; refillPerSec: number };
  quota?: ProviderQuota;
  private token?: { value: string; expiresAt: number };

  /** Leave the client id/secret empty for anonymous access (400 credits a day). */
  constructor(
    private readonly clientId: string | undefined,
    private readonly clientSecret: string | undefined,
    private readonly fetchImpl: FetchLike = globalFetch,
    dailyCredits = clientId && clientSecret ? 4000 : 400,
    private readonly now: () => number = Date.now,
    private readonly timeoutMs = 8000,
  ) {
    // A day's credits over three hours of use, the same policy FlightService paces quotas with; once a response
    // says how many credits are left, the service slows down from there.
    this.limits = { capacity: Math.min(60, dailyCredits / 50), refillPerSec: dailyCredits / 10_800 };
  }

  supports(kind: ProviderQuery['kind']): boolean {
    return kind === 'bbox' || kind === 'point' || kind === 'hex';
  }

  cost(q: ProviderQuery): number {
    const b = q.kind === 'bbox' ? q.bbox : q.kind === 'point' ? pointBox(q.lat, q.lon, q.radiusNm) : undefined;
    if (!b) return 4;
    const area = Math.abs(b.maxLat - b.minLat) * Math.abs((b.maxLon - b.minLon + 360) % 360 || 360);
    return area <= 25 ? 1 : area <= 100 ? 2 : area <= 400 ? 3 : 4;
  }

  /** fetch with a time limit; no answer in time is reported as unreachable. */
  private async timed(what: string, url: string, init: RequestInit, signal?: AbortSignal): Promise<Response> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), what === 'auth' ? Math.min(6000, this.timeoutMs) : this.timeoutMs);
    signal?.addEventListener('abort', () => ctrl.abort());
    try {
      return await this.fetchImpl(url, { ...init, signal: ctrl.signal });
    } catch (e) {
      if ((e as Error).name === 'AbortError') throw new ProviderError(`opensky ${what} timeout`, 524, OPENSKY_UNREACHABLE_BACKOFF_MS);
      throw new ProviderError(`opensky ${what} ${(e as Error).message}`);
    } finally {
      clearTimeout(timer);
    }
  }

  get anonymous(): boolean {
    return !this.clientId || !this.clientSecret;
  }

  private async accessToken(): Promise<string> {
    if (!this.clientId || !this.clientSecret) throw new ProviderError('opensky has no client credentials');
    if (this.token && this.token.expiresAt - 60_000 > this.now()) return this.token.value;
    const body = new URLSearchParams({ grant_type: 'client_credentials', client_id: this.clientId, client_secret: this.clientSecret });
    const res = await this.timed('auth', TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': USER_AGENT },
      body,
    });
    if (!res.ok) throw new ProviderError(`opensky auth HTTP ${res.status}`, res.status, unreachable(res.status) ? OPENSKY_UNREACHABLE_BACKOFF_MS : undefined);
    const j = (await res.json()) as { access_token: string; expires_in: number };
    this.token = { value: j.access_token, expiresAt: this.now() + j.expires_in * 1000 };
    return j.access_token;
  }

  async fetch(q: ProviderQuery, signal?: AbortSignal): Promise<AircraftState[]> {
    const params = new URLSearchParams({ extended: '1' });
    if (q.kind === 'hex') params.set('icao24', q.hex.replace('~', '').toLowerCase());
    else {
      const b = q.kind === 'bbox' ? q.bbox : q.kind === 'point' ? pointBox(q.lat, q.lon, q.radiusNm) : undefined;
      if (!b) throw new ProviderError(`opensky does not support ${q.kind}`);
      params.set('lamin', b.minLat.toFixed(3));
      params.set('lomin', b.minLon.toFixed(3));
      params.set('lamax', b.maxLat.toFixed(3));
      params.set('lomax', b.maxLon.toFixed(3));
    }
    const headers: Record<string, string> = { Accept: 'application/json', 'User-Agent': USER_AGENT };
    if (!this.anonymous) headers.Authorization = `Bearer ${await this.accessToken()}`;
    const res = await this.timed('data', `${API}/states/all?${params}`, { headers }, signal);
    if (res.status === 401) this.token = undefined;
    const left = parseFloat(res.headers.get('x-rate-limit-remaining') ?? '');
    // OpenSky does not say when credits come back except on a 429; until then assume the next 00:00 UTC.
    if (Number.isFinite(left)) this.quota = { remaining: Math.max(0, left), resetAt: nextUtcMidnight(this.now()) };
    if (res.status === 429) {
      const ra = Number(res.headers.get('x-rate-limit-retry-after-seconds'));
      const wait = Number.isFinite(ra) && ra > 0 ? ra * 1000 : retryAfterMs(res);
      if (wait !== undefined) this.quota = { remaining: 0, resetAt: this.now() + wait };
      throw new ProviderError('opensky credits exhausted', 429, wait);
    }
    if (!res.ok) throw new ProviderError(`opensky HTTP ${res.status}`, res.status, unreachable(res.status) ? OPENSKY_UNREACHABLE_BACKOFF_MS : undefined);
    const j = (await res.json()) as { time: number; states: StateVector[] | null };
    return (j.states ?? []).map(parseOpenSkyState).filter((a): a is AircraftState => !!a);
  }
}

export function parseOpenSkyState(s: StateVector): AircraftState | undefined {
  const [icao24, callsign, , timePos, lastContact, lon, lat, baroM, onGround, velMs, track, vrMs, , geoM, squawk, , , cat] = s;
  if (lat === null || lon === null || timePos === null) return undefined;
  const st: AircraftState = {
    hex: icao24.toLowerCase(),
    lat,
    lon,
    onGround,
    posTs: timePos * 1000,
    seenTs: lastContact * 1000,
    source: 'opensky',
  };
  const cs = callsign?.trim();
  if (cs) st.callsign = cs;
  if (baroM !== null && !onGround) st.altBaro = Math.round(baroM * M_TO_FT);
  if (geoM !== null) st.altGeom = Math.round(geoM * M_TO_FT);
  if (velMs !== null) st.gs = Math.round(velMs * MS_TO_KT * 10) / 10;
  if (track !== null) st.track = track;
  if (vrMs !== null) st.vrate = Math.round(vrMs * M_TO_FT * 60);
  if (squawk) st.squawk = squawk;
  if (cat !== undefined && CATEGORY[cat]) st.category = CATEGORY[cat];
  return st;
}

function pointBox(lat: number, lon: number, radiusNm: number): BBox {
  const dLat = (radiusNm * NM_TO_M) / 111_000;
  const dLon = dLat / Math.max(0.1, Math.cos((lat * Math.PI) / 180));
  return { minLat: lat - dLat, maxLat: lat + dLat, minLon: lon - dLon, maxLon: lon + dLon };
}
