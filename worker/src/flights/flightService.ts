import type { AircraftState, ProviderStatus, RegionResponse, SearchResult } from '../../../shared/types';
import { type BBox, inBBox } from '../../../shared/geo';
import { planBuckets, type Bucket } from '../../../shared/buckets';
import { dropStale, mergeAircraft } from '../../../shared/merge';
import { matchesPlan, planSearch } from '../../../shared/search';
import { TokenBucket } from '../lib/tokenBucket';
import { ProviderError, type ProviderAdapter, type ProviderQuery } from '../providers/types';
import type { TrackRecorder } from './trackRecorder';

export interface FlightServiceOptions {
  providers: ProviderAdapter[];
  now?: () => number;
  /** Shared cache lifetime per bucket. 2–5 s keeps upstream load flat no matter how many users watch. */
  cacheTtlMs?: number;
  /** Never serve positions older than this. */
  maxPositionAgeMs?: number;
  /** How long a request may wait for a refresh before stale data is returned. */
  maxWaitMs?: number;
  recorder?: TrackRecorder;
  sleep?: (ms: number) => Promise<void>;
  log?: (msg: string) => void;
  /**
   * Type and registration for airframes the feeds leave them out of (OpenSky never sends them; without a type every
   * aircraft is drawn as a generic airliner). Called in the background, one airframe at a time; values from the feeds
   * always win over what it returns. Null = unknown airframe; throws when the source is unavailable.
   */
  airframeLookup?: (hex: string) => Promise<{ type?: string; reg?: string } | null>;
}

interface Airframe {
  reg?: string;
  type?: string;
  category?: string;
  seen: number;
}

const AIRFRAME_MEMORY = 30_000;
const AIRFRAME_MAX_AGE_MS = 12 * 3600_000;
/** Background airframe lookups run one at a time this far apart (≈ 40 a minute; adsbdb blocks at 512). */
const LOOKUP_INTERVAL_MS = 1500;
/** An airframe is looked up at most once a day (unknown ones stay unknown for a while). */
const LOOKUP_RETRY_MS = 24 * 3600_000;
/** After a failure (source down or rate-limited): pause, and retry that airframe after this long. */
const LOOKUP_ERROR_PAUSE_MS = 30_000;
const LOOKUP_ERROR_RETRY_MS = 10 * 60_000;
const LOOKUP_QUEUE_MAX = 400;
/** A lookup answered faster than this came from the cache, not the network. */
const LOOKUP_CACHE_HIT_MS = 25;

interface BucketEntry {
  bucket: Bucket;
  aircraft: AircraftState[];
  fetchedAt: number;
  lastRequested: number;
  inflight?: Promise<void>;
  lastError?: string;
}

/** Requests (or credits) kept back from a daily quota for searches and lookups. */
const QUOTA_RESERVE = 5;
/**
 * Spread what is left of a daily quota over this much active use rather than evenly until the reset: people look
 * at the map for an hour or two, not all day. Each request also lowers the rate, so the quota tapers off instead
 * of running out.
 */
const QUOTA_ACTIVE_WINDOW_MS = 3 * 3600_000;
/**
 * Below this many requests per second across all usable providers there is not enough to refresh every fine cell
 * each few seconds, so the service polls coarse cells instead.
 */
const SCARCE_RATE = 0.3;

class ProviderRuntime {
  readonly tokens: TokenBucket;
  blockedUntil = 0;
  failures = 0;
  lastError?: string;
  lastSuccess?: number;
  /** Running slower than the provider's own rate limit to make a daily quota last. */
  paced = false;
  /** The daily quota is used up; blocked until it resets. */
  exhausted = false;

  constructor(
    readonly adapter: ProviderAdapter,
    private readonly now: () => number,
  ) {
    this.tokens = new TokenBucket(adapter.limits.capacity, adapter.limits.refillPerSec, now);
  }

  usable(kind: ProviderQuery['kind']): boolean {
    return this.adapter.supports(kind) && this.now() >= this.blockedUntil;
  }

  /** Back off after an error: honour Retry-After, otherwise exponential (1 s → 60 s; 429s start at 5 s). */
  fail(err: unknown) {
    this.failures++;
    const e = err instanceof ProviderError ? err : new ProviderError(String((err as Error)?.message ?? err));
    this.lastError = e.message;
    const base =
      e.status === 429 ? 5000 : e.status === 401 || e.status === 403 ? 600_000 : e.status === 501 || e.status === 503 ? 60_000 : 1000;
    const backoff = e.retryAfterMs ?? Math.min(60_000, base * 2 ** Math.min(6, this.failures - 1));
    this.blockedUntil = this.now() + backoff;
    this.pace();
  }

  succeed() {
    this.failures = 0;
    this.lastError = undefined;
    this.lastSuccess = this.now();
    this.pace();
  }

  /** Match the request rate to the daily quota the provider reports. */
  pace() {
    const q = this.adapter.quota;
    if (!q) return;
    const now = this.now();
    const base = this.adapter.limits.refillPerSec;
    if (q.resetAt <= now) {
      // The window it describes is over; run at the normal rate until the provider says otherwise.
      this.tokens.setRate(base);
      this.paced = this.exhausted = false;
      return;
    }
    this.exhausted = q.remaining <= QUOTA_RESERVE;
    if (this.exhausted) {
      this.blockedUntil = Math.max(this.blockedUntil, q.resetAt);
      this.lastError = 'daily quota used up';
      this.paced = true;
      return;
    }
    const windowS = Math.max(60, Math.min(q.resetAt - now, QUOTA_ACTIVE_WINDOW_MS) / 1000);
    const rate = Math.min(base, (q.remaining - QUOTA_RESERVE) / windowS);
    this.tokens.setRate(rate);
    this.paced = rate < base * 0.99;
  }

  status(): ProviderStatus {
    const now = this.now();
    return {
      id: this.adapter.id,
      enabled: true,
      ok: now >= this.blockedUntil && this.failures === 0,
      blockedUntil: this.blockedUntil > now ? this.blockedUntil : undefined,
      lastError: this.lastError,
      lastSuccess: this.lastSuccess,
      paced: this.paced || undefined,
      quotaExhausted: this.exhausted || undefined,
      quotaRemaining: this.adapter.quota?.remaining,
    };
  }
}

/**
 * Fetches live aircraft for map regions on behalf of every user.
 *
 * - The world is split into grid buckets; each bucket is fetched at most once per `cacheTtlMs` and the result is
 *   shared by all requests (in-flight requests are coalesced onto the same promise).
 * - All usable providers are queried for a bucket in parallel (as long as they have tokens) and merged by ICAO hex,
 *   freshest position wins. If no provider has a token, the request waits briefly, then serves stale data.
 * - 429/errors put a provider into exponential backoff (or Retry-After).
 */
export class FlightService {
  private readonly runtimes: ProviderRuntime[];
  private readonly cache = new Map<string, BucketEntry>();
  /**
   * Registration, type and category per airframe, from whichever provider last reported them. OpenSky sends none
   * of these, so without this memory every OpenSky-only refresh would strip them (generic 3D models, no type).
   */
  private readonly airframes = new Map<string, Airframe>();
  /** Airframes waiting for a background lookup, oldest first. */
  private readonly lookupQueue = new Set<string>();
  /** When each airframe was last looked up. */
  private readonly lookupTried = new Map<string, number>();
  private lookupRunning = false;
  private readonly now: () => number;
  private readonly ttl: number;
  private readonly maxAge: number;
  private readonly maxWait: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly log: (m: string) => void;

  constructor(private readonly opts: FlightServiceOptions) {
    this.now = opts.now ?? Date.now;
    this.ttl = opts.cacheTtlMs ?? 3000;
    this.maxAge = opts.maxPositionAgeMs ?? 90_000;
    this.maxWait = opts.maxWaitMs ?? 1500;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.log = opts.log ?? (() => {});
    this.runtimes = opts.providers.map((p) => new ProviderRuntime(p, this.now));
  }

  providerStatus(): ProviderStatus[] {
    return this.runtimes.map((r) => r.status());
  }

  /**
   * True when the providers together allow only a trickle of requests (free daily quotas being paced, or everything
   * down). Then fewer, bigger cells are polled and the stalest cell is refreshed first, so the quota covers the view.
   */
  private quotaLimited(): boolean {
    const rate = this.runtimes.filter((r) => r.usable('point')).reduce((sum, r) => sum + r.tokens.refillPerSec, 0);
    return rate < SCARCE_RATE;
  }

  /** Live aircraft for a view. */
  async region(view: BBox): Promise<RegionResponse> {
    const scarce = this.quotaLimited();
    const plan = planBuckets(view, scarce ? 1 : 0);
    // Tokens go to whichever bucket asks first, and the asking happens in call order: oldest data first (never
    // fetched before anything), so the centre cell cannot take every token while the edges go stale.
    const order = [...plan.buckets].sort((a, b) => (this.cache.get(a.id)?.fetchedAt ?? 0) - (this.cache.get(b.id)?.fetchedAt ?? 0));
    const byId = new Map(await Promise.all(order.map(async (b) => [b.id, await this.ensureBucket(b)] as const)));
    const entries = plan.buckets.map((b) => byId.get(b.id) as BucketEntry);
    const now = this.now();
    // Paced cells refresh every half a minute or more; keep aircraft a little longer so they don't blink out
    // between refreshes (the client marks such positions as estimated, then stale).
    const maxAge = scarce ? Math.max(this.maxAge, 150_000) : this.maxAge;
    const margin = 0.25;
    const padded: BBox = {
      minLat: view.minLat - margin,
      maxLat: view.maxLat + margin,
      minLon: view.minLon - margin,
      maxLon: view.maxLon + margin,
    };
    const merged = this.completeAirframes(
      dropStale(
        mergeAircraft(...entries.map((e) => e.aircraft)),
        now,
        maxAge,
      ).filter((a) => plan.truncated || inBBox(padded, a.lat, a.lon)),
    );
    const stale = entries.some((e) => now - e.fetchedAt > this.ttl * 4);
    const providers = this.providerStatus();
    const allDown = providers.length > 0 && providers.every((p) => !p.ok && p.blockedUntil);
    const neverFetched = entries.length > 0 && entries.every((e) => e.fetchedAt === 0);
    const quotaGone = allDown && providers.some((p) => p.quotaExhausted);
    return {
      now,
      aircraft: merged,
      buckets: entries.map((e) => ({ id: e.bucket.id, ageMs: e.fetchedAt ? now - e.fetchedAt : -1, count: e.aircraft.length })),
      truncated: plan.truncated,
      stale,
      providers,
      notice: quotaGone
        ? 'quota_exhausted'
        : allDown || (neverFetched && providers.length === 0)
          ? 'providers_down'
          : plan.truncated
            ? 'zoom_in'
            : scarce
              ? 'paced'
              : stale
                ? 'partial'
                : undefined,
    };
  }

  private async ensureBucket(b: Bucket): Promise<BucketEntry> {
    let e = this.cache.get(b.id);
    if (!e) {
      e = { bucket: b, aircraft: [], fetchedAt: 0, lastRequested: 0 };
      this.cache.set(b.id, e);
    }
    e.lastRequested = this.now();
    if (this.now() - e.fetchedAt < this.ttl) return e;
    if (!e.inflight) {
      const entry = e;
      entry.inflight = this.refresh(entry).finally(() => {
        entry.inflight = undefined;
      });
    }
    // Wait for the shared refresh, but never longer than maxWait when we already have something to show.
    if (e.fetchedAt === 0) await e.inflight;
    else await Promise.race([e.inflight, this.sleep(this.maxWait)]);
    return e;
  }

  private async refresh(e: BucketEntry): Promise<void> {
    const q: ProviderQuery = { kind: 'point', lat: e.bucket.lat, lon: e.bucket.lon, radiusNm: e.bucket.radiusNm };
    const results = await this.queryProviders(q, 'all');
    if (results === undefined) {
      e.lastError = 'no provider available';
      return;
    }
    e.aircraft = results;
    e.fetchedAt = this.now();
    e.lastError = undefined;
    this.opts.recorder?.observe(results);
  }

  /**
   * Run a query against providers. mode "all" merges every provider that has a token right now (waiting briefly
   * for the best one if none do); mode "first" stops at the first provider that answers.
   * Returns undefined when nothing could be queried at all.
   */
  private async queryProviders(q: ProviderQuery, mode: 'all' | 'first'): Promise<AircraftState[] | undefined> {
    const usable = this.runtimes.filter((r) => r.usable(q.kind));
    if (usable.length === 0) return undefined;
    let picked = usable.filter((r) => r.tokens.tryTake(r.adapter.cost(q)));
    if (picked.length === 0) {
      // Wait for whichever usable provider gets a token first, if that is soon enough.
      const soonest = usable
        .map((r) => ({ r, ms: r.tokens.msUntil(r.adapter.cost(q)) }))
        .sort((a, b) => a.ms - b.ms)[0];
      if (!soonest || soonest.ms > this.maxWait) return undefined;
      await this.sleep(soonest.ms);
      if (!soonest.r.tokens.tryTake(soonest.r.adapter.cost(q))) return undefined;
      picked = [soonest.r];
    }
    if (mode === 'first') picked = picked.slice(0, 1);
    // Each provider's result is booked when it arrives. Once one has answered, the rest get `maxWait` more: a provider
    // that hangs (OpenSky's login server times out from Cloudflare) must not hold up a cell that already has data.
    // A late answer still counts for that provider's health; its aircraft come with the cell's next refresh.
    const arrived: AircraftState[][] = [];
    let firstAnswer!: () => void;
    const answered = new Promise<void>((res) => (firstAnswer = res));
    const runs = picked.map((r) =>
      r.adapter.fetch(q).then(
        (list) => {
          r.succeed();
          arrived.push(list);
          firstAnswer();
        },
        (err: unknown) => {
          r.fail(err);
          this.log(`[provider ${r.adapter.id}] ${String((err as Error)?.message ?? err)}`);
        },
      ),
    );
    const all = Promise.all(runs);
    await Promise.race([all, answered.then(() => Promise.race([all, this.sleep(this.maxWait)]))]);
    const lists = [...arrived];
    if (lists.length === 0) {
      // Every picked provider failed: try the next usable one once (failover).
      {
        const fallback = this.runtimes.find((r) => !picked.includes(r) && r.usable(q.kind) && r.tokens.tryTake(r.adapter.cost(q)));
        if (fallback) {
          try {
            const res = await fallback.adapter.fetch(q);
            fallback.succeed();
            return this.withAirframes(res);
          } catch (err) {
            fallback.fail(err);
          }
        }
      }
      return undefined;
    }
    return this.withAirframes(mergeAircraft(...lists));
  }

  /** Remember what each report says about its airframe, and fill in what a report leaves out. */
  private withAirframes(list: AircraftState[]): AircraftState[] {
    const now = this.now();
    const out = list.map((a) => {
      const known = this.airframes.get(a.hex);
      if (a.reg || a.type || a.category) {
        this.airframes.set(a.hex, { reg: a.reg ?? known?.reg, type: a.type ?? known?.type, category: a.category ?? known?.category, seen: now });
      }
      if (!known || (a.reg && a.type && a.category)) return a;
      const filled = { ...a };
      if (!filled.reg && known.reg) filled.reg = known.reg;
      if (!filled.type && known.type) filled.type = known.type;
      if (!filled.category && known.category) filled.category = known.category;
      return filled;
    });
    if (this.airframes.size > AIRFRAME_MEMORY) {
      // Forget airframes not reported for half a day, then the oldest entries, keeping memory bounded.
      for (const [hex, f] of this.airframes) if (now - f.seen > AIRFRAME_MAX_AGE_MS) this.airframes.delete(hex);
      for (const hex of this.airframes.keys()) {
        if (this.airframes.size <= AIRFRAME_MEMORY * 0.8) break;
        this.airframes.delete(hex);
      }
    }
    return out;
  }

  /**
   * Fill in airframe fields learned since a bucket was fetched (feeds or background lookups) and queue lookups for
   * aircraft still without a type.
   */
  private completeAirframes(list: AircraftState[]): AircraftState[] {
    const out = list.map((a) => {
      const known = this.airframes.get(a.hex);
      if (!known || ((a.reg || !known.reg) && (a.type || !known.type) && (a.category || !known.category))) return a;
      return { ...a, reg: a.reg ?? known.reg, type: a.type ?? known.type, category: a.category ?? known.category };
    });
    if (!this.opts.airframeLookup) return out;
    const now = this.now();
    for (const a of out) {
      if (a.type || this.lookupQueue.size >= LOOKUP_QUEUE_MAX || !/^[0-9a-f]{6}$/.test(a.hex) || this.lookupQueue.has(a.hex)) continue;
      const tried = this.lookupTried.get(a.hex);
      if (tried === undefined || now - tried >= LOOKUP_RETRY_MS) this.lookupQueue.add(a.hex);
    }
    if (this.lookupQueue.size) void this.drainLookups();
    return out;
  }

  /** Work through the lookup queue in the background, gently. New entries added meanwhile are picked up. */
  private async drainLookups(): Promise<void> {
    const lookup = this.opts.airframeLookup;
    if (this.lookupRunning || !lookup) return;
    this.lookupRunning = true;
    try {
      for (const hex of this.lookupQueue) {
        this.lookupQueue.delete(hex);
        this.lookupTried.set(hex, this.now());
        const started = Date.now();
        try {
          const f = await lookup(hex);
          if (f && (f.type || f.reg)) {
            const known = this.airframes.get(hex);
            // What the feeds reported wins; the lookup only fills gaps.
            this.airframes.set(hex, { reg: known?.reg ?? f.reg, type: known?.type ?? f.type, category: known?.category, seen: this.now() });
          }
        } catch (e) {
          this.opts.log?.(`airframe lookup ${hex} failed: ${(e as Error)?.message ?? e}`);
          this.lookupTried.set(hex, this.now() - LOOKUP_RETRY_MS + LOOKUP_ERROR_RETRY_MS);
          await this.sleep(LOOKUP_ERROR_PAUSE_MS);
        }
        // Answers from the cache (a restarted hub relearning airframes) cost the source nothing: no need to pause.
        if (Date.now() - started > LOOKUP_CACHE_HIT_MS) await this.sleep(LOOKUP_INTERVAL_MS);
      }
    } finally {
      this.lookupRunning = false;
    }
    if (this.lookupTried.size > AIRFRAME_MEMORY) {
      const cutoff = this.now() - LOOKUP_RETRY_MS;
      for (const [hex, t] of this.lookupTried) if (t < cutoff) this.lookupTried.delete(hex);
    }
  }

  /** Search by flight number / callsign / registration / hex: cached buckets first, then upstream. */
  async search(input: string): Promise<SearchResult> {
    const plan = planSearch(input);
    const now = this.now();
    const local = mergeAircraft(
      ...[...this.cache.values()].map((e) => e.aircraft.filter((a) => matchesPlan(a, plan) && now - a.posTs < this.maxAge)),
    );
    if (local.length) return { query: plan.raw, candidates: plan.callsigns, aircraft: local };
    const queries: ProviderQuery[] = [
      ...plan.callsigns.slice(0, 2).map((callsign) => ({ kind: 'callsign' as const, callsign })),
      ...plan.hexes.slice(0, 1).map((hex) => ({ kind: 'hex' as const, hex })),
      ...plan.regs.slice(0, 1).map((reg) => ({ kind: 'reg' as const, reg })),
    ];
    const found: AircraftState[][] = [];
    for (const q of queries) {
      const res = await this.queryProviders(q, 'first');
      if (res?.length) {
        found.push(res);
        break;
      }
    }
    return { query: plan.raw, candidates: plan.callsigns, aircraft: dropStale(mergeAircraft(...found), now, this.maxAge) };
  }

  /** Latest state for one aircraft (used by alerts). Looks at the cache first. */
  async lookup(target: { hex?: string; callsign?: string }): Promise<AircraftState | undefined> {
    const now = this.now();
    for (const e of this.cache.values()) {
      const hit = e.aircraft.find(
        (a) => (target.hex && a.hex === target.hex) || (target.callsign && a.callsign?.toUpperCase() === target.callsign.toUpperCase()),
      );
      if (hit && now - e.fetchedAt < 30_000) return hit;
    }
    const q: ProviderQuery | undefined = target.hex
      ? { kind: 'hex', hex: target.hex }
      : target.callsign
        ? { kind: 'callsign', callsign: target.callsign }
        : undefined;
    if (!q) return undefined;
    const res = await this.queryProviders(q, 'first');
    return res?.sort((a, b) => b.posTs - a.posTs)[0];
  }

  /** Forget buckets nobody has asked for in a while. */
  prune(idleMs = 5 * 60_000) {
    const now = this.now();
    for (const [id, e] of this.cache) if (now - e.lastRequested > idleMs && !e.inflight) this.cache.delete(id);
  }

  /** Airframes remembered (type / registration) and waiting for a lookup: for /api/status. */
  get airframeStats() {
    return { known: this.airframes.size, queued: this.lookupQueue.size };
  }

  get cachedBuckets(): number {
    return this.cache.size;
  }
}
