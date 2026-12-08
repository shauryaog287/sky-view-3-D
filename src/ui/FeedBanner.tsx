import { fmtTime } from '../lib/format';
import { feedStatus } from '../scene/liveFeed';

/** One-line status for the live data: errors, provider outages, coverage gaps, zoom hints. */
export function FeedBanner() {
  const s = feedStatus.value;
  let text: string | undefined;
  let tone: 'info' | 'warn' | 'error' = 'info';
  if (s.state === 'error') {
    tone = 'error';
    text = s.notice === 'offline' ? "You're offline — showing the last known positions." : `Live data unavailable: ${s.error ?? 'server error'}. Retrying…`;
  } else if (s.notice === 'quota_exhausted') {
    tone = 'warn';
    const back = Math.min(...s.providers.filter((p) => p.quotaExhausted && p.blockedUntil).map((p) => p.blockedUntil as number));
    text = `Today's free live-data quota is used up${Number.isFinite(back) ? `; live positions resume at ${fmtTime(back)}` : ''}. Showing the last known positions.`;
  } else if (s.notice === 'providers_down') {
    tone = 'error';
    text = 'Flight data providers are not responding. Retrying…';
  } else if (s.notice === 'zoom_in') {
    text = 'Showing flights near the centre of the view — zoom in to see more.';
  } else if (s.notice === 'no_aircraft' && s.state === 'ok') {
    tone = 'warn';
    text = 'No aircraft reported here. Coverage is limited over oceans and remote areas.';
  } else if (s.stale && s.notice !== 'paced') {
    tone = 'warn';
    text = 'Live data is delayed (provider rate limit). Positions are estimated.';
  }
  if (!text) return null;
  return (
    <div class={`banner banner-${tone}`} role="status" data-testid="feed-banner">
      {text}
    </div>
  );
}

export function FlightCount() {
  const s = feedStatus.value;
  if (s.state === 'idle') return null;
  const paced = s.notice === 'paced';
  const title = paced
    ? 'Aircraft in view. Live data comes from free daily quotas, so each area refreshes every half a minute or so; positions in between are estimated from speed and heading.'
    : 'Aircraft in view';
  const dot = s.state === 'error' || s.notice === 'quota_exhausted' ? 'var(--red)' : paced ? 'var(--amber)' : 'var(--green)';
  return (
    <div class="layer-badge" data-testid="flight-count" data-paced={paced || undefined} title={title}>
      <span class="dot" style={{ background: dot }} aria-hidden="true" />
      <span class="num">{s.count}</span> flights
    </div>
  );
}
