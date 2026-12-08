import { signal } from '@preact/signals';
import type { AircraftState } from '../../shared/types';
import { MotionTrack } from '../motion/smoother';
import { isNonAircraft, modelClassFor, type ModelClass } from '../../shared/aircraftTypes';
import { modelIdFor } from '../../shared/aircraftModels';
import { airlineFromCallsign, fleetTypeFromCallsign } from '../../shared/airlines';

/** Type to draw: the reported one, else the airline's main type unless the emitter category says it is another size. */
const drawType = (s: AircraftState) => {
  if (s.type) return s.type;
  const guess = fleetTypeFromCallsign(s.callsign);
  if (!guess || !s.category) return guess;
  const g = modelClassFor(guess);
  const c = modelClassFor(undefined, s.category);
  // "A2" (small, 15,500–75,000 lb) covers turboprops and regional jets as well as business jets.
  return g === c || (s.category === 'A2' && (g === 'turboprop' || g === 'regional')) ? guess : undefined;
};
const classFor = (s: AircraftState) => modelClassFor(drawType(s), s.category);
const modelFor = (s: AircraftState, cls: ModelClass) => modelIdFor(drawType(s), cls, airlineFromCallsign(s.callsign)?.icao);

export interface LiveAircraft {
  hex: string;
  /** Latest raw report (provider units). */
  state: AircraftState;
  motion: MotionTrack;
  modelClass: ModelClass;
  /** 3D model for this aircraft's ICAO type (see shared/aircraftModels). */
  modelId: string;
  /** Client time of the last ingested fix. */
  lastUpdate: number;
  firstSeen: number;
}

/**
 * Every aircraft currently known to the client. Positions are NOT reactive (the scene reads them every frame);
 * `version` bumps only when aircraft are added/removed so lists and counts can re-render cheaply.
 */
export class AircraftStore {
  readonly map = new Map<string, LiveAircraft>();
  readonly version = signal(0);
  readonly count = signal(0);
  /** server time − client time, smoothed (ms). Converts provider timestamps to the client clock. */
  private clockOffset: number | undefined;
  /** Aircraft that must never be pruned while far from the view (followed / selected). */
  readonly pinned = new Set<string>();

  noteServerTime(serverNow: number, clientNow: number) {
    const off = serverNow - clientNow;
    this.clockOffset = this.clockOffset === undefined ? off : this.clockOffset * 0.8 + off * 0.2;
  }

  toClient(serverMs: number): number {
    return serverMs - (this.clockOffset ?? 0);
  }

  ingest(list: AircraftState[], now = performance.timeOrigin + performance.now()) {
    let changed = false;
    for (const s of list) {
      // Airport vehicles, beacons and towers transmit too; they are not flights.
      if (isNonAircraft(s)) continue;
      let a = this.map.get(s.hex);
      const fixT = Math.min(this.toClient(s.posTs), now);
      if (!a) {
        const modelClass = classFor(s);
        a = { hex: s.hex, state: s, motion: new MotionTrack(), modelClass, modelId: modelFor(s, modelClass), lastUpdate: now, firstSeen: now };
        this.map.set(s.hex, a);
        changed = true;
      } else if (s.posTs < a.state.posTs) {
        continue;
      } else {
        // Keep enrichment fields if this report lacks them.
        const before = a.state;
        a.state = { ...a.state, ...stripUndefined(s) };
        if (a.state.type !== before.type || a.state.callsign !== before.callsign || a.state.category !== before.category) {
          a.modelClass = classFor(a.state);
          a.modelId = modelFor(a.state, a.modelClass);
        }
        a.lastUpdate = now;
      }
      a.motion.update(
        {
          t: fixT,
          lat: s.lat,
          lon: s.lon,
          // Pressure altitude: comparable with airport elevations (MSL); render heights add a per-airport offset.
          altFt: s.onGround ? null : (s.altBaro ?? s.altGeom ?? null),
          gsKt: s.gs,
          track: s.track,
          vrateFpm: s.vrate,
          trackRate: s.trackRate,
          roll: s.roll,
        },
        now,
      );
    }
    if (changed) this.bump();
  }

  /** Remove aircraft we have not heard about for `maxAgeMs` (unless pinned). */
  prune(now: number, maxAgeMs = 90_000, keep?: (a: LiveAircraft) => boolean) {
    let changed = false;
    for (const [hex, a] of this.map) {
      if (this.pinned.has(hex) && now - a.lastUpdate < 10 * 60_000) continue;
      if (now - a.lastUpdate > maxAgeMs && !(keep?.(a) ?? false)) {
        this.map.delete(hex);
        changed = true;
      }
    }
    if (changed) this.bump();
  }

  get(hex: string | null | undefined): LiveAircraft | undefined {
    return hex ? this.map.get(hex) : undefined;
  }

  private bump() {
    this.version.value++;
    this.count.value = this.map.size;
  }
}

function stripUndefined<T extends object>(o: T): Partial<T> {
  const out: Partial<T> = {};
  for (const [k, v] of Object.entries(o)) if (v !== undefined) (out as Record<string, unknown>)[k] = v;
  return out;
}

export const aircraftStore = new AircraftStore();

export function nowMs(): number {
  return performance.timeOrigin + performance.now();
}
