import { useEffect, useState } from 'preact/hooks';
import { aircraftStore, nowMs } from '../state/aircraftStore';
import { cameraMode, cockpit3d, followHex, uiTick, viewCutAt } from '../state/selection';
import { getScene } from '../scene/controller';
import { solarElevationDeg } from '../../shared/sun';
import { sceneNowMs } from '../scene/sceneTime';

function useViewport() {
  const [size, setSize] = useState(() => [innerWidth, innerHeight] as const);
  useEffect(() => {
    const on = () => setSize([innerWidth, innerHeight]);
    addEventListener('resize', on);
    return () => removeEventListener('resize', on);
  }, []);
  return size;
}

const clamp01 = (x: number) => Math.max(0, Math.min(1, x));

/** Mix two #rrggbb colours. */
function mix(a: string, b: string, t: number) {
  const pa = [1, 3, 5].map((i) => parseInt(a.slice(i, i + 2), 16));
  const pb = [1, 3, 5].map((i) => parseInt(b.slice(i, i + 2), 16));
  return `rgb(${pa.map((v, i) => Math.round(v + (pb[i] - v) * t)).join(',')})`;
}

function followedPose() {
  const a = aircraftStore.get(followHex.value);
  return a ? { pose: a.motion.sample(nowMs()), state: a.state } : undefined;
}

/**
 * Window-seat view: the cabin side wall around a real-shaped airliner window — a moulded surround, the deep reveal,
 * a half-drawn shade and the little bleed hole in the inner pane. The cabin dims after sunset. Pointer events pass
 * through to the globe.
 */
export function WindowSeatFrame() {
  const [W, H] = useViewport();
  uiTick.value;
  if (cameraMode.value !== 'window' || !followHex.value) return null;
  const f = followedPose();
  const elev = f ? solarElevationDeg(f.pose.lat, f.pose.lon, sceneNowMs()) : 30;
  const n = clamp01((3 - elev) / 12); // 0 day … 1 night

  const phone = W < 760;
  // Sized to clear the top bar and the view dock; real cabin windows are about 0.7 as wide as they are tall.
  const h = Math.round(Math.min(W * 0.9, H * (phone ? 0.5 : 0.6)));
  const w = Math.round(Math.min(W * 0.66, h * 0.7));
  const cx = W / 2;
  const cy = phone ? H * 0.4 : H * 0.47;
  const r = w * 0.42;
  const reveal = Math.max(18, w * 0.085);
  const trim = Math.max(10, w * 0.045);
  const rr = (pad: number) => ({ x: cx - w / 2 - pad, y: cy - h / 2 - pad, width: w + pad * 2, height: h + pad * 2, rx: r + pad, ry: r + pad });
  const shadeH = h * 0.17;

  const wallTop = mix('#d7d3cb', '#3a342e', n);
  const wallBot = mix('#a8a39a', '#191715', n);
  const trimHi = mix('#f1eee8', '#5b544c', n);
  const trimLo = mix('#bdb8ae', '#2b2723', n);
  const revTop = mix('#e9e6e0', '#4a443d', n);
  const revBot = mix('#8d8980', '#151311', n);
  const shade = mix('#efece6', '#6a625a', n);

  return (
    <svg class="window-seat" width={W} height={H} viewBox={`0 0 ${W} ${H}`} aria-hidden="true">
      <defs>
        <linearGradient id="ws-wall" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stop-color={wallTop} />
          <stop offset="1" stop-color={wallBot} />
        </linearGradient>
        <radialGradient id="ws-vignette" cx={cx} cy={cy} r={Math.max(W, H) * 0.75} gradientUnits="userSpaceOnUse">
          <stop offset="0.35" stop-color="#000" stop-opacity="0" />
          <stop offset="1" stop-color="#000" stop-opacity={0.38 + n * 0.3} />
        </radialGradient>
        <linearGradient id="ws-trim" x1="0" y1="0" x2="0.35" y2="1">
          <stop offset="0" stop-color={trimHi} />
          <stop offset="1" stop-color={trimLo} />
        </linearGradient>
        <linearGradient id="ws-reveal" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stop-color={revTop} />
          <stop offset="0.55" stop-color={mix('#c4c0b8', '#2c2824', n)} />
          <stop offset="1" stop-color={revBot} />
        </linearGradient>
        <linearGradient id="ws-shade" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stop-color={shade} />
          <stop offset="0.85" stop-color={mix('#dcd8d0', '#57504a', n)} />
          <stop offset="1" stop-color={mix('#b5b0a6', '#3a3530', n)} />
        </linearGradient>
        <linearGradient id="ws-glare" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stop-color="#fff" stop-opacity="0.10" />
          <stop offset="0.4" stop-color="#fff" stop-opacity="0" />
        </linearGradient>
        <mask id="ws-wall-mask">
          <rect width={W} height={H} fill="#fff" />
          <rect {...rr(reveal + trim)} fill="#000" />
        </mask>
        <mask id="ws-trim-mask">
          <rect {...rr(reveal + trim)} fill="#fff" />
          <rect {...rr(reveal)} fill="#000" />
        </mask>
        <mask id="ws-reveal-mask">
          <rect {...rr(reveal)} fill="#fff" />
          <rect {...rr(0)} fill="#000" />
        </mask>
        <clipPath id="ws-pane">
          <rect {...rr(0)} />
        </clipPath>
      </defs>
      {/* Side wall with two panel seams, darker towards the edges. */}
      <g mask="url(#ws-wall-mask)">
        <rect width={W} height={H} fill="url(#ws-wall)" />
        <path d={`M${cx - w * 1.15} 0V${H}M${cx + w * 1.15} 0V${H}`} stroke="#000" stroke-opacity="0.12" stroke-width="2" />
        <rect width={W} height={H} fill="url(#ws-vignette)" />
      </g>
      {/* Moulded window surround and the deep reveal down to the pane. */}
      <rect {...rr(reveal + trim)} fill="url(#ws-trim)" mask="url(#ws-trim-mask)" />
      <rect {...rr(reveal + trim)} fill="none" stroke="#000" stroke-opacity="0.18" stroke-width="1.5" />
      <rect {...rr(reveal)} fill="url(#ws-reveal)" mask="url(#ws-reveal-mask)" />
      <rect {...rr(reveal)} fill="none" stroke="#000" stroke-opacity="0.22" stroke-width="1.2" />
      <g clip-path="url(#ws-pane)">
        <rect {...rr(0)} fill="url(#ws-glare)" />
        {/* Window shade, a little way down, with its finger grip. */}
        <rect x={cx - w / 2 - 2} y={cy - h / 2 - 2} width={w + 4} height={shadeH + 2} fill="url(#ws-shade)" />
        <rect x={cx - w / 2 - 2} y={cy - h / 2 + shadeH - 3} width={w + 4} height="3" fill="#000" fill-opacity="0.22" />
        <rect x={cx - w * 0.12} y={cy - h / 2 + shadeH - 9} width={w * 0.24} height="5" rx="2.5" fill="#000" fill-opacity="0.16" />
        <rect x={cx - w / 2 - 2} y={cy - h / 2 + shadeH} width={w + 4} height="10" fill="#000" fill-opacity="0.12" />
      </g>
      <rect {...rr(0)} fill="none" stroke="#000" stroke-opacity="0.35" stroke-width="2" />
      {/* Bleed hole in the inner pane. */}
      <circle cx={cx} cy={cy + h * 0.36} r={Math.max(2, w * 0.006)} fill="#000" fill-opacity="0.45" />
    </svg>
  );
}

/** Pilot's-eye HUD: ground speed, altitude, heading tape and climb rate, in head-up-display green. */
export function CockpitHud() {
  uiTick.value;
  // The 3D flight deck has real instruments; this overlay is for aircraft without one (and while it loads).
  if (cameraMode.value !== 'cockpit' || !followHex.value || cockpit3d.value) return null;
  const f = followedPose();
  if (!f) return null;
  const { pose, state } = f;
  const gs = state.gs ?? pose.gsKt;
  const alt = state.onGround ? 0 : pose.altFt ?? 0;
  const vs = state.onGround ? 0 : pose.vrateFpm;
  const hdg = Number.isFinite(pose.heading) ? ((pose.heading % 360) + 360) % 360 : 0;

  const PX = 4.2; // pixels per degree on the heading tape
  const ticks = [];
  for (let d = Math.floor((hdg - 32) / 5) * 5; d <= hdg + 32; d += 5) {
    const x = 140 + (d - hdg) * PX;
    const major = d % 10 === 0;
    ticks.push(<line key={`t${d}`} x1={x} x2={x} y1={major ? 20 : 25} y2="32" />);
    if (major)
      ticks.push(
        <text key={`l${d}`} x={x} y="14" text-anchor="middle">
          {String(((((d / 10) % 36) + 36) % 36) || 36).padStart(2, '0')}
        </text>,
      );
  }

  const roll = Number.isFinite(pose.roll) ? pose.roll : 0;
  const bank = [-60, -45, -30, -20, -10, 0, 10, 20, 30, 45, 60].map((b) => {
    const t = (b * Math.PI) / 180;
    const len = b % 30 === 0 ? 9 : 5;
    return <line key={b} x1={Math.sin(t) * 92} y1={-Math.cos(t) * 92} x2={Math.sin(t) * (92 + len)} y2={-Math.cos(t) * (92 + len)} />;
  });

  return (
    <div class="hud" aria-hidden="true">
      <svg class="hud-hdg" viewBox="0 0 280 46" width="280" height="46">
        <defs>
          <linearGradient id="hud-fade">
            <stop offset="0" stop-color="#fff" stop-opacity="0" />
            <stop offset="0.18" stop-color="#fff" />
            <stop offset="0.82" stop-color="#fff" />
            <stop offset="1" stop-color="#fff" stop-opacity="0" />
          </linearGradient>
          <mask id="hud-fade-mask">
            <rect width="280" height="46" fill="url(#hud-fade)" />
          </mask>
        </defs>
        <g class="hud-ink" mask="url(#hud-fade-mask)">
          {ticks}
        </g>
        <path class="hud-ink fill" d="M140 35l-5 8h10z" />
      </svg>
      <div class="hud-hdg-num num">{String(Math.round(hdg) % 360).padStart(3, '0')}°</div>
      <svg class="hud-center" viewBox="-120 -112 240 140" width="240" height="140">
        <g class="hud-ink">
          {bank}
          <path d="M-46 0H-18L-9 9L0 0L9 9L18 0H46" />
          <circle r="2" class="fill" />
        </g>
        <path class="hud-ink fill" d="M0 -90l-5.5 9h11z" transform={`rotate(${-roll})`} />
      </svg>
      <div class="hud-box hud-spd num">
        <small>GS</small>
        {gs !== undefined && Number.isFinite(gs) ? Math.round(gs) : '—'}
      </div>
      <div class="hud-box hud-alt num">
        <small>ALT</small>
        {alt >= 18_000 ? `FL${Math.round(alt / 100)}` : Math.round(alt / 10) * 10}
        <span class={`hud-vs ${Math.abs(vs) < 100 ? '' : vs > 0 ? 'up' : 'down'}`}>{Math.abs(vs) < 100 ? 'LVL' : `${vs > 0 ? '▲' : '▼'} ${Math.abs(Math.round(vs / 100) * 100)}`}</span>
      </div>
    </div>
  );
}

/**
 * Covers an instant camera cut (cockpit, window, tower, runway) until the new view's ground has loaded, then fades in,
 * so the first frames of black globe and blurry low-detail tiles are never seen.
 */
export function ViewCut() {
  const at = viewCutAt.value;
  const [state, setState] = useState<'off' | 'on' | 'fade'>('off');
  useEffect(() => {
    if (!at) return;
    setState('on');
    let raf = 0;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      cancelAnimationFrame(raf);
      setState('fade');
    };
    // A moving camera never reaches "all tiles loaded", so wait until only a handful of tiles are still queued.
    const s = getScene();
    let queued = Infinity;
    const unlisten = s?.viewer.scene.globe.tileLoadProgressEvent.addEventListener((n: number) => (queued = n));
    const loaded = () => {
      if (!s) return true;
      const g = s.baseLayers.googleTileset;
      const globe = s.viewer.scene.globe.tilesLoaded || queued <= 8;
      return globe && (!g || !g.show || g.tilesLoaded);
    };
    const tick = () => {
      const t = performance.now() - at;
      if ((t > 250 && loaded()) || t > 1400) return finish();
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    // Timers still run when frames are throttled (background tab): never leave the cover up.
    const cap = setTimeout(finish, 1500);
    const off = setTimeout(() => setState('off'), 1500 + 600);
    return () => {
      done = true;
      unlisten?.();
      cancelAnimationFrame(raf);
      clearTimeout(cap);
      clearTimeout(off);
    };
  }, [at]);
  useEffect(() => {
    if (state !== 'fade') return;
    const t = setTimeout(() => setState('off'), 520);
    return () => clearTimeout(t);
  }, [state]);
  if (state === 'off') return null;
  return <div class={`view-cut${state === 'fade' ? ' fade' : ''}`} aria-hidden="true" />;
}
