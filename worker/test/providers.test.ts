import { describe, expect, it } from 'vitest';
import { adsbLolProvider } from '../src/providers/readsb';
import { OPENSKY_UNREACHABLE_BACKOFF_MS, OpenSkyProvider, parseOpenSkyState } from '../src/providers/opensky';
import { CommercialProviderStub } from '../src/providers/commercialStub';
import { createProviders } from '../src/providers';
import { ProviderError } from '../src/providers/types';
import DEL from '../../fixtures/adsb-v2/DEL.json';

function fakeFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const calls: string[] = [];
  const fn = async (input: string | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.url;
    calls.push(url);
    return handler(url, init);
  };
  return { fn, calls };
}

describe('ReadsbV2Provider (adsb.lol)', () => {
  it('builds point URLs and parses the response', async () => {
    const f = fakeFetch(() => Response.json(DEL));
    const p = adsbLolProvider(f.fn);
    const list = await p.fetch({ kind: 'point', lat: 28.5665, lon: 77.1031, radiusNm: 60 });
    expect(f.calls[0]).toBe('https://api.adsb.lol/v2/point/28.5665/77.1031/60');
    expect(list.length).toBe((DEL as { ac: unknown[] }).ac.length);
    expect(list[0].source).toBe('adsblol');
  });

  it('maps callsign / hex / reg queries', async () => {
    const f = fakeFetch(() => Response.json({ now: Date.now(), ac: [] }));
    const p = adsbLolProvider(f.fn);
    await p.fetch({ kind: 'callsign', callsign: 'igo2132' });
    await p.fetch({ kind: 'hex', hex: '801822' });
    await p.fetch({ kind: 'reg', reg: 'vt-nhc' });
    expect(f.calls).toEqual([
      'https://api.adsb.lol/v2/callsign/IGO2132',
      'https://api.adsb.lol/v2/hex/801822',
      'https://api.adsb.lol/v2/reg/VT-NHC',
    ]);
    expect(p.supports('bbox')).toBe(false);
  });

  it('surfaces 429 with Retry-After', async () => {
    const f = fakeFetch(() => new Response('slow down', { status: 429, headers: { 'Retry-After': '7' } }));
    const err = await adsbLolProvider(f.fn)
      .fetch({ kind: 'hex', hex: 'abcdef' })
      .catch((e) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect(err.status).toBe(429);
    expect(err.retryAfterMs).toBe(7000);
  });

  it('sends the API key and remembers the daily quota from the rate-limit headers', async () => {
    let key: string | undefined;
    const f = fakeFetch((_url, init) => {
      key = (init?.headers as Record<string, string>)['x-api-key'];
      return Response.json(
        { now: Date.now(), ac: [] },
        { headers: { 'x-ratelimit-limit': '1000, 1000;w=86400', 'x-ratelimit-remaining': '436', 'x-ratelimit-reset': '61353' } },
      );
    });
    const p = adsbLolProvider(f.fn, 'k-123');
    const before = Date.now();
    await p.fetch({ kind: 'hex', hex: 'abcdef' });
    expect(key).toBe('k-123');
    expect(p.quota?.remaining).toBe(436);
    expect(p.quota!.resetAt - before).toBeGreaterThanOrEqual(61_353_000);
    expect(p.quota!.resetAt - before).toBeLessThan(61_363_000);
  });

  it('counts keyed requests against the daily limit when no rate-limit headers come back', async () => {
    const f = fakeFetch(() => Response.json({ now: Date.now(), ac: [] }));
    const p = adsbLolProvider(f.fn, 'k-123');
    const before = Date.now();
    await p.fetch({ kind: 'hex', hex: 'abcdef' });
    await p.fetch({ kind: 'hex', hex: 'abcdef' });
    expect(p.quota?.remaining).toBe(998);
    const d = new Date(before);
    expect(p.quota?.resetAt).toBe(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1));
  });

  it('uses the configured daily limit for a feeder key', async () => {
    const f = fakeFetch(() => Response.json({ now: Date.now(), ac: [] }));
    const p = adsbLolProvider(f.fn, 'k-123', 7200);
    await p.fetch({ kind: 'hex', hex: 'abcdef' });
    expect(p.quota?.remaining).toBe(7199);
  });

  it('treats a keyed 429 with a long Retry-After as the day used up, a short one as a burst', async () => {
    let retryAfter: string | undefined;
    const f = fakeFetch(() =>
      retryAfter ? new Response('', { status: 429, headers: { 'Retry-After': retryAfter } }) : Response.json({ now: Date.now(), ac: [] }),
    );
    const p = adsbLolProvider(f.fn, 'k-123');
    await p.fetch({ kind: 'hex', hex: 'abcdef' });
    retryAfter = '2';
    await expect(p.fetch({ kind: 'hex', hex: 'abcdef' })).rejects.toMatchObject({ status: 429 });
    expect(p.quota?.remaining).toBe(998);
    retryAfter = '18000';
    await expect(p.fetch({ kind: 'hex', hex: 'abcdef' })).rejects.toMatchObject({ status: 429 });
    expect(p.quota?.remaining).toBe(0);
  });

  it('sends no key header without a key', async () => {
    let headers: Record<string, string> = {};
    const f = fakeFetch((_url, init) => {
      headers = init?.headers as Record<string, string>;
      return Response.json({ now: Date.now(), ac: [] });
    });
    const p = adsbLolProvider(f.fn);
    await p.fetch({ kind: 'hex', hex: 'abcdef' });
    expect('x-api-key' in headers).toBe(false);
    expect(p.quota).toBeUndefined();
  });
});

describe('OpenSkyProvider', () => {
  it('gets an OAuth2 client-credentials token once and reuses it', async () => {
    let tokenCalls = 0;
    const f = fakeFetch((url, init) => {
      if (url.includes('openid-connect/token')) {
        tokenCalls++;
        expect(String(init?.body)).toContain('grant_type=client_credentials');
        return Response.json({ access_token: 'tok', expires_in: 1800 });
      }
      expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer tok');
      return Response.json({
        time: 1700000000,
        states: [['801822', 'IGO2132 ', 'India', 1700000000, 1700000001, 76.8, 27.7, 7900, false, 219.4, 182.8, 8.1, null, 8230, '0561', false, 0, 4]],
      });
    });
    const p = new OpenSkyProvider('id', 'secret', f.fn);
    const a = await p.fetch({ kind: 'bbox', bbox: { minLat: 27, maxLat: 29, minLon: 76, maxLon: 78 } });
    await p.fetch({ kind: 'hex', hex: '801822' });
    expect(tokenCalls).toBe(1);
    expect(a[0]).toMatchObject({ hex: '801822', callsign: 'IGO2132', category: 'A3', source: 'opensky' });
    expect(a[0].altBaro).toBe(25919);
    expect(a[0].gs).toBeCloseTo(426.5, 0);
    expect(a[0].vrate).toBe(1594);
  });

  it('works anonymously without credentials and tracks the credits left', async () => {
    const urls: string[] = [];
    const f = fakeFetch((url, init) => {
      urls.push(url);
      expect((init?.headers as Record<string, string>).Authorization).toBeUndefined();
      return Response.json({ time: 1700000000, states: [] }, { headers: { 'X-Rate-Limit-Remaining': '396' } });
    });
    const p = new OpenSkyProvider(undefined, undefined, f.fn, undefined, () => Date.UTC(2026, 11, 8, 6, 0));
    await p.fetch({ kind: 'point', lat: 28.5, lon: 77.1, radiusNm: 60 });
    expect(urls.every((u) => !u.includes('openid-connect'))).toBe(true);
    expect(p.quota).toEqual({ remaining: 396, resetAt: Date.UTC(2026, 11, 9) });
    expect(p.limits.refillPerSec).toBeCloseTo(400 / 10_800, 6);
  });

  it('learns when credits come back from a 429', async () => {
    const f = fakeFetch(() => new Response('', { status: 429, headers: { 'X-Rate-Limit-Retry-After-Seconds': '3600' } }));
    const p = new OpenSkyProvider(undefined, undefined, f.fn, undefined, () => 1_000_000);
    const err = await p.fetch({ kind: 'hex', hex: '801822' }).catch((e) => e);
    expect(err.status).toBe(429);
    expect(err.retryAfterMs).toBe(3_600_000);
    expect(p.quota).toEqual({ remaining: 0, resetAt: 1_000_000 + 3_600_000 });
  });

  it('gives up on an unreachable login server quickly and stays away for a while', async () => {
    // From Cloudflare the login server answers 522 (origin timed out) after many seconds.
    const f = fakeFetch(() => new Response('', { status: 522 }));
    const p = new OpenSkyProvider('id', 'secret', f.fn);
    const err = await p.fetch({ kind: 'hex', hex: '801822' }).catch((e) => e);
    expect(err.message).toBe('opensky auth HTTP 522');
    expect(err.retryAfterMs).toBe(OPENSKY_UNREACHABLE_BACKOFF_MS);
    // No answer at all: cut off at the time limit.
    const hang = new OpenSkyProvider('id', 'secret', (_u, init) => new Promise((_r, rej) => init?.signal?.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' })))), 4000, Date.now, 30);
    const t0 = Date.now();
    const err2 = await hang.fetch({ kind: 'hex', hex: '801822' }).catch((e) => e);
    expect(err2.message).toBe('opensky auth timeout');
    expect(err2.retryAfterMs).toBe(OPENSKY_UNREACHABLE_BACKOFF_MS);
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  it('charges credits by area', () => {
    const p = new OpenSkyProvider('id', 's', fetch);
    expect(p.cost({ kind: 'bbox', bbox: { minLat: 0, maxLat: 4, minLon: 0, maxLon: 4 } })).toBe(1);
    expect(p.cost({ kind: 'bbox', bbox: { minLat: 0, maxLat: 10, minLon: 0, maxLon: 10 } })).toBe(2);
    expect(p.cost({ kind: 'bbox', bbox: { minLat: 0, maxLat: 30, minLon: 0, maxLon: 30 } })).toBe(4);
  });

  it('ignores states without position', () => {
    expect(parseOpenSkyState(['a', null, 'x', null, 1, null, null, null, false, null, null, null, null, null, null, false, 0])).toBeUndefined();
  });
});

describe('provider config', () => {
  it('defaults to the free feeds, with OpenSky anonymous when there are no credentials', () => {
    const { active, skipped } = createProviders({} as never);
    expect(active.map((p) => p.id)).toEqual(['adsblol', 'opensky']);
    expect((active[1] as OpenSkyProvider).anonymous).toBe(true);
    expect(active[1].limits.refillPerSec).toBeCloseTo(400 / 10_800, 6);
    expect(skipped).toEqual([]);
  });

  it('uses an OpenSky account when one is configured', () => {
    const { active } = createProviders({ PROVIDERS: 'opensky', OPENSKY_CLIENT_ID: 'a', OPENSKY_CLIENT_SECRET: 'b' } as never);
    expect((active[0] as OpenSkyProvider).anonymous).toBe(false);
    expect(active[0].limits.refillPerSec).toBeCloseTo(4000 / 10_800, 6);
  });

  it('switching to a licensed feed is a config change', async () => {
    const { active } = createProviders({ PROVIDERS: 'commercial' } as never);
    expect(active.map((p) => p.id)).toEqual(['commercial']);
    expect(active[0].commercialUseAllowed).toBe(true);
    await expect(new CommercialProviderStub(undefined, undefined).fetch({ kind: 'hex', hex: 'a' })).rejects.toThrow(/not configured/);
  });
});
