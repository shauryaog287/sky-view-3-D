import { signal } from '@preact/signals';

export type CameraMode = 'free' | 'orbit' | 'chase' | 'cockpit' | 'window' | 'tower' | 'runway';

/** Selected aircraft (info panel) and followed aircraft (camera). */
export const selectedHex = signal<string | null>(null);
export const followHex = signal<string | null>(null);
export const cameraMode = signal<CameraMode>('free');
/**
 * Set (to performance.now()) when the camera cuts instantly to a new place (cockpit, window, tower, runway): the UI
 * covers the first frames, which show half-loaded terrain, and fades in once the ground has loaded.
 */
export const viewCutAt = signal(0);
/** True while the cockpit camera shows the 3D flight deck (the flat HUD overlay is the fallback). */
export const cockpit3d = signal(false);
/** Pinned flights for quick switching (multi-follow is a Pro feature). */
export const pinnedHexes = signal<string[]>([]);
/** 4 Hz UI clock so panels can show ticking data age without re-rendering every frame. */
export const uiTick = signal(0);
setInterval(() => (uiTick.value = (uiTick.value + 1) % 1_000_000), 250);
