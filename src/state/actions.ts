import { BoundingSphere, Cartesian3, HeadingPitchRange, Math as CesiumMath } from 'cesium';
import type { AircraftState } from '../../shared/types';
import { getScene } from '../scene/controller';
import { aircraftStore, nowMs } from './aircraftStore';
import { cameraMode, followHex, pinnedHexes, selectedHex, viewCutAt, type CameraMode } from './selection';
import { canUseFeature, maxPinned, upsellFor } from './entitlements';
import { toast } from './store';
import { ensureFlightInfo } from './flightInfo';

/** Feature gate for each camera mode. */
export const CAMERA_FEATURE = {
  free: 'live_globe',
  orbit: 'follow_cam',
  chase: 'follow_cam',
  cockpit: 'cockpit_cam',
  window: 'follow_cam',
  tower: 'tower_cam',
  runway: 'tower_cam',
} as const;

export function selectAircraft(hex: string | null) {
  selectedHex.value = hex;
  const a = aircraftStore.get(hex);
  if (a) ensureFlightInfo(a.hex, a.state.callsign);
}

/** Make sure an aircraft from search results is in the store, then select it and fly the camera there. */
export function showAircraft(state: AircraftState) {
  aircraftStore.ingest([state]);
  const scene = getScene();
  if (scene && followHex.value && followHex.value !== state.hex && cameraMode.value !== 'free') {
    // Searching while riding along: take the same view on the new flight. Otherwise the follow camera would
    // keep tracking the old one while the panel shows the new one. Ground cameras need an airport nearby.
    const mode = cameraMode.value;
    const ground = mode === 'tower' || mode === 'runway';
    if (follow(state.hex, ground && !scene.prepareGroundCamera(state.hex, mode) ? 'chase' : mode)) return;
    stopFollow();
  }
  selectAircraft(state.hex);
  if (!scene) return;
  const a = aircraftStore.get(state.hex);
  const pose = a?.motion.sample(nowMs());
  if (!pose) return;
  // Orbit the aircraft itself so it ends up in the middle of the screen (an offset destination left it near the
  // top edge). 30 km keeps it inside the range where its 3D model is drawn.
  const at = Cartesian3.fromDegrees(pose.lon, pose.lat, (pose.altFt ?? 0) * 0.3048);
  scene.viewer.camera.flyToBoundingSphere(new BoundingSphere(at, 0), {
    offset: new HeadingPitchRange(0, CesiumMath.toRadians(-55), 30_000),
    duration: 1.8,
  });
}

/** Ride along with a flight in the given view. Returns false when the view is not available. */
export function follow(hex: string, mode: Exclude<CameraMode, 'free'>): boolean {
  const feature = CAMERA_FEATURE[mode];
  if (!canUseFeature(feature)) {
    upsellFor.value = feature;
    return false;
  }
  const scene = getScene();
  if (!scene) return false;
  if ((mode === 'tower' || mode === 'runway') && !scene.prepareGroundCamera(hex, mode)) {
    toast('Tower and runway cameras work when the flight is near an airport (approach or departure).', 'warn', 5000);
    return false;
  }
  selectAircraft(hex);
  // Instant cuts land the camera somewhere new before its terrain and imagery have loaded: cover that.
  const cut = mode === 'cockpit' || mode === 'window' || mode === 'tower' || mode === 'runway';
  if (cut && (followHex.value !== hex || cameraMode.value !== mode)) viewCutAt.value = performance.now();
  followHex.value = hex;
  cameraMode.value = mode;
  scene.cameras.follow(hex, mode, nowMs());
  return true;
}

/** Stop following; the camera eases out to a view over the flight (it stays selected). */
export function stopFollow() {
  followHex.value = null;
  cameraMode.value = 'free';
  getScene()?.cameras.stop(true);
}

export function togglePin(hex: string) {
  const cur = pinnedHexes.value;
  if (cur.includes(hex)) {
    pinnedHexes.value = cur.filter((h) => h !== hex);
    return;
  }
  if (cur.length >= maxPinned.value) {
    if (!canUseFeature('multi_follow')) upsellFor.value = 'multi_follow';
    else toast(`You can pin up to ${maxPinned.value} flights.`, 'warn');
    return;
  }
  pinnedHexes.value = [...cur, hex];
}
