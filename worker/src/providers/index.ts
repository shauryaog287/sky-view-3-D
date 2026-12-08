import type { Env } from '../env';
import { intVar, listVar } from '../env';
import { adsbLolProvider, airplanesLiveProvider } from './readsb';
import { OpenSkyProvider } from './opensky';
import { CommercialProviderStub } from './commercialStub';
import { FixtureProvider } from './fixture';
import { globalFetch, type FetchLike, type ProviderAdapter } from './types';

/** The free feeds that still work without paying: adsb.lol (ODbL) and OpenSky (anonymous unless an account is set). */
export const DEFAULT_PROVIDERS = ['adsblol', 'opensky'];

/**
 * Build the provider list from config. Order matters: earlier providers are preferred when tokens are scarce.
 * Switching to a licensed feed is a config change: PROVIDERS=commercial (+ COMMERCIAL_PROVIDER / COMMERCIAL_API_KEY).
 * Providers missing credentials run in their keyless tier where one exists (adsb.lol, OpenSky) and are otherwise
 * skipped and reported as disabled in /api/status.
 */
export function createProviders(env: Env, fetchImpl: FetchLike = globalFetch): { active: ProviderAdapter[]; skipped: string[] } {
  const active: ProviderAdapter[] = [];
  const skipped: string[] = [];
  for (const id of listVar(env.PROVIDERS, DEFAULT_PROVIDERS)) {
    switch (id) {
      case 'adsblol':
        active.push(adsbLolProvider(fetchImpl, env.ADSBLOL_API_KEY, intVar(env.ADSBLOL_DAILY_LIMIT, 1000)));
        break;
      case 'airplaneslive':
        active.push(airplanesLiveProvider(fetchImpl));
        break;
      case 'opensky':
        if (env.OPENSKY_CLIENT_ID && env.OPENSKY_CLIENT_SECRET) {
          active.push(new OpenSkyProvider(env.OPENSKY_CLIENT_ID, env.OPENSKY_CLIENT_SECRET, fetchImpl, intVar(env.OPENSKY_DAILY_CREDITS, 4000)));
        } else {
          // Anonymous access: 400 credits a day. A free account (OPENSKY_CLIENT_ID/SECRET) gives 4,000.
          active.push(new OpenSkyProvider(undefined, undefined, fetchImpl, 400));
        }
        break;
      case 'commercial':
        active.push(new CommercialProviderStub(env.COMMERCIAL_PROVIDER, env.COMMERCIAL_API_KEY));
        break;
      case 'fixture':
        active.push(new FixtureProvider());
        break;
      default:
        skipped.push(`${id} (unknown)`);
    }
  }
  return { active, skipped };
}
