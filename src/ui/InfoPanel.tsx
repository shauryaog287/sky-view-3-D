import { useEffect, useState } from 'preact/hooks';
import type { JSX } from 'preact';
import { aircraftStore, nowMs } from '../state/aircraftStore';
import { cameraMode, followHex, pinnedHexes, selectedHex, uiTick } from '../state/selection';
import { flightInfo, ensureFlightInfo } from '../state/flightInfo';
import { useFeature } from '../state/entitlements';
import { selectAircraft, stopFollow, togglePin } from '../state/actions';
import { flightPhases, flightRunways, PHASE_LABEL, type RunwayLabel } from '../state/phases';
import { openReplay, replay } from '../state/replay';
import { openAlertSheet } from '../state/alerts';
import { flightNumberFromCallsign, airlineFromCallsign } from '../../shared/airlines';
import { paintSchemeFor } from '../../shared/liveries';
import { routeFit } from '../../shared/routeFit';
import { fmtAge, fmtAltFeet, fmtHeading, fmtKmh, freshness } from '../lib/format';
import type { AirportRef, FlightInfo, WeatherInfo } from '../../shared/types';
import type { Pose } from '../motion/smoother';
import { focusWeather } from '../state/weather';
import { IconArrow, IconBell, IconChevron, IconClose, IconPin, IconPlane, IconReplay } from './icons';

function useMedia(query: string): boolean {
  const [match, setMatch] = useState(() => typeof matchMedia !== 'undefined' && matchMedia(query).matches);
  useEffect(() => {
    const mq = matchMedia(query);
    const on = () => setMatch(mq.matches);
    on();
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, [query]);
  return match;
}

export function InfoPanel() {
  const hex = selectedHex.value;
  const [expanded, setExpanded] = useState(false);
  const phone = useMedia('(max-width: 759px)');
  uiTick.value; // re-render 4×/s for live values and data age
  const a = aircraftStore.get(hex);
  const following = !!a && followHex.value === a.hex;
  const mode = cameraMode.value;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && selectedHex.value && !document.querySelector('.sheet-backdrop')) {
        if (followHex.value) stopFollow();
        else selectAircraft(null);
      }
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, []);
  // Each new view starts with the panel tucked away again.
  useEffect(() => setExpanded(false), [hex, following, mode]);

  if (!hex || replay.value) return null;
  if (!a) {
    return (
      <aside class="panel info-panel" aria-label="Flight details" data-testid="info-panel">
        <div class="fp-head">
          <span class="al-badge unknown" aria-hidden="true">
            <IconPlane size={20} />
          </span>
          <div class="fp-title">
            <h2 class="callsign num">{hex.toUpperCase()}</h2>
            <div class="subtle">No longer reported by our data sources</div>
          </div>
          <button class="icon-btn small" aria-label="Close" onClick={() => selectAircraft(null)}>
            <IconClose size={18} />
          </button>
        </div>
      </aside>
    );
  }

  const s = a.state;
  ensureFlightInfo(a.hex, s.callsign);
  const now = nowMs();
  const pose = a.motion.sample(now);
  const ageMs = now - a.motion.lastFixTime;
  const fresh = freshness(ageMs);
  const infoRaw = flightInfo.value[a.hex];
  const info: FlightInfo | undefined = typeof infoRaw === 'object' ? infoRaw : undefined;
  const flightNo = flightNumberFromCallsign(s.callsign);
  const al = airlineFromCallsign(s.callsign);
  const airline = info?.airline?.name ?? al?.name;
  const alIcao = info?.airline?.icao ?? al?.icao;
  const phase = flightPhases.value[a.hex];
  const pinned = pinnedHexes.value.includes(a.hex);
  const immersive = following && (mode === 'window' || mode === 'cockpit');
  const collapsible = following && (phone || immersive);
  const compact = collapsible && !expanded;
  const gs = s.gs ?? pose.gsKt;
  const route = routeProgress(info, pose, s.onGround ? 0 : gs, !!s.onGround);
  // The flight number comes from the same callsign as the route: when the aircraft is not flying that route, the
  // callsign is probably left over from an earlier flight, so do not present the number as this flight's.
  const flightLabel = flightNo && route.suspect ? 'flight unconfirmed' : flightNo;

  return (
    <aside
      class={`panel info-panel ${following ? 'following' : ''} ${compact ? 'compact' : ''} ${immersive ? `immersive view-${mode}` : ''}`}
      aria-label={`Flight details for ${s.callsign ?? a.hex}`}
      data-testid="info-panel"
    >
      <div class="fp-head">
        <AirlineBadge icao={alIcao} code={info?.airline?.iata ?? al?.iata} color={al?.color} />
        <div class="fp-title">
          <h2 class="callsign num" data-testid="info-callsign">
            {s.callsign ?? s.reg ?? a.hex.toUpperCase()}
          </h2>
          <div class="subtle">{(route.suspect ? [airline, flightLabel] : [flightLabel, airline]).filter(Boolean).join(' · ') || 'Unknown operator'}</div>
        </div>
        <div class="head-actions">
          {collapsible && (
            <button class="icon-btn small ghost" aria-expanded={!compact} aria-label={compact ? 'Show flight details' : 'Hide flight details'} onClick={() => setExpanded(compact)}>
              <IconChevron size={18} up={compact} />
            </button>
          )}
          <button class={`icon-btn small ghost ${pinned ? 'on' : ''}`} aria-pressed={pinned} aria-label={pinned ? 'Unpin flight' : 'Pin flight'} title={pinned ? 'Unpin' : 'Pin for quick switching'} onClick={() => togglePin(a.hex)}>
            <IconPin size={18} />
          </button>
          <button class="icon-btn small ghost" aria-label="Close" title="Close (Esc)" onClick={() => (following ? stopFollow() : selectAircraft(null))}>
            <IconClose size={18} />
          </button>
        </div>
      </div>

      <div class="chips">
        {phase && (
          <span class={`chip phase phase-${phase}`}>
            <span class="dot" aria-hidden="true" />
            {PHASE_LABEL[phase]}
          </span>
        )}
        <span class={`chip fresh-${fresh}`} title="Positions between updates are estimated from speed, track and climb rate" data-testid="data-age">
          <span class="dot pulse" aria-hidden="true" />
          {fresh === 'live' ? 'Live' : fresh === 'estimated' ? 'Estimated' : 'Stale'} · {fmtAge(ageMs)}
        </span>
        {flightRunways.value[a.hex] && <RunwayChip r={flightRunways.value[a.hex]} />}
        {s.squawk && ['7500', '7600', '7700'].includes(s.squawk) && <span class="chip danger">Squawk {s.squawk}</span>}
        {focusWeather.value?.key === a.hex && <WeatherChip w={focusWeather.value.info} />}
      </div>

      {compact ? (
        route.known &&
        (route.suspect ? (
          <div class="route-mini route-suspect">Route unverified</div>
        ) : (
          <div class="route-mini num">
            {route.from} <span class="rm-arrow">→</span> {route.to}
            {route.togoKm !== undefined && <span class="subtle"> · {fmtKm(route.togoKm)} to go</span>}
          </div>
        ))
      ) : (
        <Route info={info} loading={infoRaw === 'loading'} route={route} />
      )}

      <Stats pose={pose} gs={gs} onGround={!!s.onGround} />

      {!compact && (
        <>
          <dl class="fp-details">
            <Detail label="Aircraft" value={info?.aircraft?.type ?? info?.aircraft?.manufacturer ?? s.type ?? '—'} tag={s.type ?? info?.aircraft?.icaoType} />
            <Detail label="Registration" value={s.reg ?? info?.aircraft?.reg ?? '—'} />
            {info?.aircraft?.owner && <Detail label="Owner" value={info.aircraft.owner} />}
            <Detail label="Squawk" value={s.squawk ?? '—'} />
            <Detail label="ICAO hex" value={a.hex.toUpperCase()} />
            <Detail label="Position from" value={`${sourceLabel(s.source)}${s.mlat ? ' (MLAT)' : ''}`} />
          </dl>

          <div class="action-row">
            <FeatureButton id="replay" label="Replay" icon={<IconReplay size={18} />} onClick={() => openReplay(a.hex)} />
            <FeatureButton id="alerts" label="Alert me" icon={<IconBell size={18} />} onClick={() => openAlertSheet(a.hex)} />
          </div>
          {info?.source && info.source !== 'Sample data' && <p class="fineprint">Route & airframe from {info.source}; schedules can be wrong for ad-hoc flights.</p>}
        </>
      )}
    </aside>
  );
}

function AirlineBadge({ icao, code, color }: { icao?: string; code?: string; color?: string }) {
  const scheme = paintSchemeFor(icao);
  const bg = scheme?.tail ?? color;
  if (!bg || !(code ?? icao)) {
    return (
      <span class="al-badge unknown" aria-hidden="true">
        <IconPlane size={20} />
      </span>
    );
  }
  const bg2 = scheme?.tail2 ?? bg;
  return (
    <span class={`al-badge ${isLight(bg) ? 'light' : ''}`} style={{ '--al': bg, '--al2': bg2 }} aria-hidden="true">
      {code ?? icao}
    </span>
  );
}

function isLight(hex: string) {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!m) return false;
  const [r, g, b] = [m[1], m[2], m[3]].map((h) => parseInt(h, 16) / 255);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.62;
}

interface RouteProgress {
  known: boolean;
  from: string;
  to: string;
  /** 0..1 along the great circle, when both airports have coordinates. */
  progress?: number;
  togoKm?: number;
  /** Minutes left at the current ground speed. */
  etaMin?: number;
  /** The aircraft is far off this route: callsign-based schedule data that is stale or reused for another flight. */
  suspect?: boolean;
}

function code(ap?: AirportRef) {
  return ap?.iata ?? ap?.icao ?? '???';
}

function gcKm(lat1: number, lon1: number, lat2: number, lon2: number) {
  const r = Math.PI / 180;
  const dLat = (lat2 - lat1) * r;
  const dLon = (lon2 - lon1) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(h)));
}

function routeProgress(info: FlightInfo | undefined, pose: Pose, gsKt: number | undefined, onGround: boolean): RouteProgress {
  const o = info?.origin;
  const d = info?.destination;
  const out: RouteProgress = { known: !!(o || d), from: code(o), to: code(d) };
  if (o?.lat === undefined || o.lon === undefined || d?.lat === undefined || d.lon === undefined) return out;
  const flown = gcKm(o.lat, o.lon, pose.lat, pose.lon);
  const togo = gcKm(pose.lat, pose.lon, d.lat, d.lon);
  const total = gcKm(o.lat, o.lon, d.lat, d.lon);
  if (total < 20) return out;
  if (routeFit(o, d, { lat: pose.lat, lon: pose.lon, heading: pose.heading, gsKt: gsKt ?? pose.gsKt, onGround }) === 'off_route') {
    return { ...out, suspect: true };
  }
  out.progress = Math.max(0, Math.min(1, flown / (flown + togo)));
  out.togoKm = togo;
  if (gsKt && gsKt > 60 && togo > 5) out.etaMin = (togo / (gsKt * 1.852)) * 60;
  return out;
}

function fmtKm(km: number) {
  return km < 10 ? `${km.toFixed(1)} km` : `${Math.round(km).toLocaleString('en-US')} km`;
}

function fmtDuration(min: number) {
  const m = Math.round(min);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`;
}

function Route({ info, loading, route }: { info?: FlightInfo; loading: boolean; route: RouteProgress }) {
  if (loading) return <div class="route muted shimmer">Looking up the route…</div>;
  if (!route.known) return <div class="route muted">Route not published for this flight</div>;
  const o = info?.origin;
  const d = info?.destination;
  if (route.suspect) {
    return (
      <div class="route route-unverified" data-testid="route">
        <div class="route-meta route-suspect">Route unverified</div>
        <div class="route-meta route-note">
          {info?.callsign ?? 'This callsign'} is listed as {route.from} → {route.to}, but this aircraft isn't flying that way. Its callsign
          may be left over from an earlier flight.
        </div>
      </div>
    );
  }
  const p = route.progress;
  return (
    <div class="route" data-testid="route">
      <div class="ap">
        <div class="code num">{route.from}</div>
        <div class="city">{o?.city ?? o?.name ?? ''}</div>
      </div>
      <div class="ap right">
        <div class="code num">{route.to}</div>
        <div class="city">{d?.city ?? d?.name ?? ''}</div>
      </div>
      <div class={`track ${p === undefined ? 'unknown' : ''}`} style={{ '--p': p ?? 0.5 }} aria-hidden="true">
        <span class="track-fill" />
        <span class="track-plane">
          <IconPlane size={16} />
        </span>
      </div>
      {info?.routeReversed && (
        <div class="route-meta route-note" title="The published schedule lists this flight the other way round; shown the way it is actually flying">
          Direction from live track
        </div>
      )}
      {route.togoKm !== undefined && (
        <div class="route-meta">
          <span>
            <b class="num">{fmtKm(route.togoKm)}</b> to go
          </span>
          {route.etaMin !== undefined && (
            <span title="At the current ground speed, along the great circle">
              ≈ <b class="num">{fmtDuration(route.etaMin)}</b> left
            </span>
          )}
        </div>
      )}
    </div>
  );
}

const CARDINAL = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];

function Stats({ pose, gs, onGround }: { pose: Pose; gs?: number; onGround: boolean }) {
  const alt = onGround ? null : pose.altFt;
  const vs = onGround ? 0 : pose.vrateFpm;
  const dir = !Number.isFinite(vs) || Math.abs(vs) < 100 ? 'level' : vs > 0 ? 'up' : 'down';
  const hdg = pose.heading;
  const altVal = alt === null ? 'GND' : alt === undefined || !Number.isFinite(alt) ? '—' : alt >= 18_000 ? `FL${Math.round(alt / 100)}` : (alt < 1000 ? Math.round(alt / 10) * 10 : Math.round(alt / 50) * 50).toLocaleString('en-US');
  return (
    <div class="stats">
      <div class="stat">
        <span class="st-label">Altitude</span>
        <span class="st-val num">
          {altVal}
          {alt !== null && alt !== undefined && alt < 18_000 && <small>ft</small>}
        </span>
        <span class="st-sub">{alt === null ? 'On the ground' : alt !== undefined && alt >= 18_000 ? fmtAltFeet(alt) : 'Barometric'}</span>
        <span class="st-gauge" style={{ '--g': Math.max(0, Math.min(1, (alt ?? 0) / 43_000)) }} aria-hidden="true" />
      </div>
      <div class="stat">
        <span class="st-label">Speed</span>
        <span class="st-val num">
          {gs !== undefined && Number.isFinite(gs) ? Math.round(gs) : '—'}
          <small>kt</small>
        </span>
        <span class="st-sub">{fmtKmh(gs) || 'Ground speed'}</span>
        <span class="st-gauge" style={{ '--g': Math.max(0, Math.min(1, (gs ?? 0) / 560)) }} aria-hidden="true" />
      </div>
      <div class={`stat vs-${dir}`}>
        <span class="st-label">Vertical</span>
        <span class="st-val num">
          {dir === 'level' ? 'Level' : Math.abs(Math.round(vs / 10) * 10).toLocaleString('en-US')}
          {dir !== 'level' && <small>fpm</small>}
        </span>
        <span class="st-sub">{dir === 'up' ? 'Climbing' : dir === 'down' ? 'Descending' : onGround ? 'On the ground' : 'Holding altitude'}</span>
        <span class="st-icon">
          <IconArrow dir={dir} size={20} />
        </span>
      </div>
      <div class="stat">
        <span class="st-label">Track</span>
        <span class="st-val num">{fmtHeading(hdg)}</span>
        <span class="st-sub">{Number.isFinite(hdg) ? `Heading ${CARDINAL[Math.round((((hdg % 360) + 360) % 360) / 45) % 8]}` : 'Unknown'}</span>
        <span class="st-icon compass" aria-hidden="true">
          <svg viewBox="0 0 32 32" width="30" height="30">
            <circle cx="16" cy="16" r="14" fill="none" stroke="currentColor" stroke-opacity="0.35" stroke-width="1.5" />
            <text x="16" y="8.6" text-anchor="middle" font-size="6.5" fill="currentColor" fill-opacity="0.7" font-weight="700">
              N
            </text>
            <g transform={`rotate(${Number.isFinite(hdg) ? hdg : 0} 16 16)`}>
              <path d="M16 6.5l3 10.5h-6z" fill="var(--accent)" />
              <path d="M16 25.5l-3-8.5h6z" fill="currentColor" fill-opacity="0.35" />
            </g>
          </svg>
        </span>
      </div>
    </div>
  );
}

function Detail({ label, value, tag }: { label: string; value: string; tag?: string }) {
  return (
    <div class="detail">
      <dt>{label}</dt>
      <dd>
        <span class="num">{value}</span>
        {tag && tag !== value && <span class="tag num">{tag}</span>}
      </dd>
    </div>
  );
}

function FeatureButton({ id, label, icon, onClick }: { id: 'replay' | 'alerts'; label: string; icon: JSX.Element; onClick: () => void }) {
  const f = useFeature(id);
  return (
    <button class={`btn ${f.allowed ? '' : 'locked'}`} onClick={() => f.run(onClick)} data-testid={`btn-${id}`}>
      {icon}
      <span>{label}</span>
      {!f.allowed && (
        <span class="pro-badge inline" aria-label="Pro feature">
          PRO
        </span>
      )}
    </button>
  );
}

function sourceLabel(id: string) {
  return { adsblol: 'adsb.lol', airplaneslive: 'airplanes.live', opensky: 'OpenSky', commercial: 'licensed feed', fixture: 'sample data' }[id] ?? id;
}

function WeatherChip({ w }: { w: WeatherInfo }) {
  const m = w.metar;
  const layer = m?.clouds[0];
  const vis = w.visibilityM;
  const parts = [
    layer ? `${layer.cover} ${layer.baseFt.toLocaleString('en-US')} ft` : w.cloudCover !== undefined ? `Cloud ${Math.round(w.cloudCover)}%` : undefined,
    vis !== undefined ? `Vis ${vis >= 10_000 ? '10+ km' : vis >= 1000 ? `${(vis / 1000).toFixed(1)} km` : `${Math.round(vis / 50) * 50} m`}` : undefined,
    m?.wx,
    m?.station,
  ].filter(Boolean);
  return (
    <span class="chip weather" title={m?.raw ?? w.sources.join(', ')} data-testid="weather-chip">
      ☁ {parts.join(' · ')}
    </span>
  );
}

const RUNWAY_SOURCE: Record<RunwayLabel['source'], string> = {
  aligned: 'Lined up with this runway',
  traffic: 'Runway in use — learned from other aircraft landing and taking off',
  wind: 'Expected from the wind (no recent traffic seen)',
  geometry: 'Best guess from the approach direction',
};

function RunwayChip({ r }: { r: RunwayLabel }) {
  const sure = r.source === 'aligned';
  return (
    <span class={`chip runway ${sure ? '' : 'guess'}`} title={RUNWAY_SOURCE[r.source]} data-testid="runway-chip">
      {r.kind === 'arr' ? '↘' : '↗'} {r.airport} RWY {r.ident}
      {!sure && <span class="subtle"> · {r.source === 'traffic' ? 'in use' : 'expected'}</span>}
    </span>
  );
}
