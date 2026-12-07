import { useEffect } from 'preact/hooks';
import type { JSX } from 'preact';
import { aircraftStore } from '../state/aircraftStore';
import { cameraMode, followHex, selectedHex, type CameraMode } from '../state/selection';
import { CAMERA_FEATURE, follow, stopFollow } from '../state/actions';
import { canUseFeature, runFeature, useFeature } from '../state/entitlements';
import { flightPhases } from '../state/phases';
import { isAirportPhase } from '../../shared/phase';
import { replay } from '../state/replay';
import { IconChase, IconCockpit, IconExit, IconOrbit, IconRunway, IconTower, IconWindow } from './icons';

type View = Exclude<CameraMode, 'free'>;

const VIEWS: { mode: View; label: string; hint: string; Icon: (p: { size?: number }) => JSX.Element }[] = [
  { mode: 'chase', label: 'Chase', hint: 'Behind the aircraft', Icon: IconChase },
  { mode: 'orbit', label: 'Orbit', hint: 'Drag to circle the aircraft', Icon: IconOrbit },
  { mode: 'window', label: 'Window', hint: 'Passenger window seat', Icon: IconWindow },
  { mode: 'cockpit', label: 'Cockpit', hint: 'Pilot’s view', Icon: IconCockpit },
  { mode: 'tower', label: 'Tower', hint: 'From the control tower (near airports)', Icon: IconTower },
  { mode: 'runway', label: 'Runway', hint: 'From the runway (near airports)', Icon: IconRunway },
];

function typing(e: KeyboardEvent) {
  const t = e.target as HTMLElement | null;
  return !!t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
}

/** Camera switcher shown while a flight is selected: one tap for each view, 1–6 / V on a keyboard, Exit to let go. */
export function ViewDock() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const hex = selectedHex.value;
      if (!hex || replay.value || e.ctrlKey || e.metaKey || e.altKey || typing(e) || document.querySelector('.sheet-backdrop')) return;
      const n = Number(e.key);
      if (n >= 1 && n <= VIEWS.length) {
        const v = VIEWS[n - 1];
        runFeature(CAMERA_FEATURE[v.mode], () => follow(hex, v.mode));
        e.preventDefault();
      } else if (e.key === 'v' || e.key === 'V') {
        // Next view this user can open (tower and runway only near airports).
        const ground = isAirportPhase(flightPhases.value[hex]);
        const usable = VIEWS.filter((v) => canUseFeature(CAMERA_FEATURE[v.mode]) && (ground || (v.mode !== 'tower' && v.mode !== 'runway')));
        if (!usable.length) return;
        const cur = followHex.value === hex ? usable.findIndex((v) => v.mode === cameraMode.value) : -1;
        follow(hex, usable[(cur + (e.shiftKey ? usable.length - 1 : 1)) % usable.length].mode);
        e.preventDefault();
      }
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, []);

  const hex = selectedHex.value;
  if (!hex || replay.value || !aircraftStore.get(hex)) return null;
  const following = followHex.value === hex;
  const ground = isAirportPhase(flightPhases.value[hex]);

  return (
    <nav class={`view-dock ${following ? 'following' : ''}`} aria-label="Camera views" data-testid="view-dock">
      <div class="dock-views" role="group" aria-label="Camera">
        {VIEWS.map((v, i) => (
          <ViewTile key={v.mode} hex={hex} view={v} index={i} active={following && cameraMode.value === v.mode} suggest={ground && (v.mode === 'tower' || v.mode === 'runway')} />
        ))}
      </div>
      {following && (
        <>
          <span class="dock-sep" aria-hidden="true" />
          <button class="dock-exit" onClick={stopFollow} title="Stop following (Esc)" data-testid="cam-stop">
            <IconExit />
            <span class="vt-label">Exit</span>
          </button>
        </>
      )}
    </nav>
  );
}

function ViewTile({ hex, view, index, active, suggest }: { hex: string; view: (typeof VIEWS)[number]; index: number; active: boolean; suggest: boolean }) {
  const f = useFeature(CAMERA_FEATURE[view.mode]);
  const { Icon } = view;
  return (
    <button
      class={`view-tile ${active ? 'on' : ''} ${f.allowed ? '' : 'locked'} ${suggest && !active && f.allowed ? 'suggest' : ''}`}
      aria-pressed={active}
      aria-label={`${view.label} view${f.allowed ? '' : ' (Pro)'}`}
      title={`${view.label} — ${view.hint} (${index + 1})`}
      onClick={() => f.run(() => follow(hex, view.mode))}
      data-testid={`cam-${view.mode}`}
    >
      <Icon />
      <span class="vt-label">{view.label}</span>
      <kbd class="vt-key" aria-hidden="true">
        {index + 1}
      </kbd>
      {!f.allowed && (
        <span class="pro-badge" aria-hidden="true">
          PRO
        </span>
      )}
      {suggest && !active && f.allowed && <span class="vt-dot" aria-hidden="true" />}
    </button>
  );
}
