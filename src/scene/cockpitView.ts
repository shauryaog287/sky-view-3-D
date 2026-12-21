import {
  Cartesian3,
  CustomShader,
  LightingModel,
  Math as CesiumMath,
  Matrix4,
  Model,
  PerspectiveFrustum,
  ShadowMode,
  TextureUniform,
  UniformType,
  Cartesian4,
  type Viewer,
} from 'cesium';
import type { FrameAircraft } from './aircraftLayer';
import type { PhaseTracker } from './phaseTracker';
import type { LiveAircraft, AircraftStore } from '../state/aircraftStore';
import { aircraftModelMatrix } from './orientation';
import { CockpitDisplays, type CockpitData, type CockpitTraffic, type CockpitWaypoint } from './cockpitDisplays';
import { modelEntry } from '../../shared/aircraftModels';
import { routeFit } from '../../shared/routeFit';
import { bearingDeg, clamp, haversineM, NM_TO_M } from '../../shared/geo';
import { skyTone, solarElevationDeg } from '../../shared/sun';
import { sceneNowMs } from './sceneTime';
import { flightInfo } from '../state/flightInfo';
import { focusWeather } from '../state/weather';
import { cockpit3d } from '../state/selection';

const MODEL_URL = '/models/cockpit/airliner.glb?v=2';
/** The flight deck was modelled for a fuselage this wide (outer radius, m); other airliners scale it. */
const DESIGN_RADIUS = 1.85;
/** In the model: the skin's centre is this far below the eye, and the nose tip this far ahead of it. */
const CENTRE_BELOW_EYE = 0.6;
const NOSE_AHEAD_OF_EYE = 3.12;
const CAPTAIN_LEFT = 0.53;
const DEFAULT_PITCH = -11;
const DEFAULT_FOV = 74;
/** Classes that get the airliner flight deck; the rest keep the HUD overlay. */
const DECK_CLASSES = new Set(['narrowbody', 'widebody', 'regional', 'turboprop', 'generic']);

const scratchM = new Matrix4();
const scratchM2 = new Matrix4();
const scratchV = new Cartesian3();
const scratchDir = new Cartesian3();
const scratchUp = new Cartesian3();

/** Airbus and the A220 fly with sidesticks; everyone else here has a control column. */
function hasSidestick(type?: string): boolean {
  const t = (type ?? '').toUpperCase();
  return /^A3|^A2|^BCS|^A19N|^A20N|^A21N/.test(t);
}

/**
 * The 3D flight deck for the cockpit camera: the baked model from scripts/blender/cockpit.py placed at the followed
 * aircraft's captain's seat, its displays drawn live from the flight (see cockpitDisplays), lit by the time of day,
 * and a camera at the captain's eye that the user can look around with (drag), zoom (wheel / pinch) and recentre
 * (double-click).
 */
export class CockpitView {
  private model?: Model;
  private loading?: Promise<void>;
  private failed = false;
  private readonly displays: CockpitDisplays;
  private readonly shader: CustomShader;
  private active = false;
  private hex?: string;
  private yaw = 0;
  private pitch = DEFAULT_PITCH;
  private fov = DEFAULT_FOV;
  private lastDraw = 0;
  private lastTraffic = 0;
  private traffic: CockpitTraffic[] = [];
  private airports: CockpitWaypoint[] = [];
  private lastLight = 0;
  private readonly light = new Cartesian4(1, 0, 1, 0);
  private readonly tint = new Cartesian3(1, 1, 1);
  private readonly drawMs: number;
  private pointers = new Map<number, { x: number; y: number }>();
  private pinch?: number;
  private sidestick?: boolean;
  private readonly detach: () => void;

  constructor(
    private readonly viewer: Viewer,
    private readonly store: AircraftStore,
    private readonly phases: PhaseTracker,
  ) {
    const phone = matchMedia('(max-width: 759px), (pointer: coarse)').matches;
    this.displays = new CockpitDisplays(phone ? 0.5 : 1);
    this.drawMs = phone ? 125 : 70;
    this.shader = new CustomShader({
      lightingModel: LightingModel.UNLIT,
      uniforms: {
        u_screens: {
          type: UniformType.SAMPLER_2D,
          value: new TextureUniform({
            typedArray: new Uint8Array(this.displays.width * this.displays.height * 4),
            width: this.displays.width,
            height: this.displays.height,
          }),
        },
        // x: daylight on the deck, y: flood lighting, z: display brightness, w: unused
        u_light: { type: UniformType.VEC4, value: this.light },
        u_tint: { type: UniformType.VEC3, value: this.tint },
      },
      fragmentShaderText: `
        void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) {
          if (material.emissive.r > 0.5) {
            // Display glass: the live canvas, plus a little daylight sheen on the glass.
            vec3 c = texture(u_screens, fsInput.attributes.texCoord_0).rgb;
            c = pow(c, vec3(2.2));
            material.diffuse = c * u_light.z + vec3(0.018, 0.021, 0.026) * u_light.x;
          } else {
            vec3 base = material.diffuse;
            // Flood lights are aimed at the panels and consoles: full below the glareshield, fading up the posts
            // to a faint spill on the roof lining. (glTF is Y-up; heights are metres from the eye.)
            float h = fsInput.attributes.positionMC.y;
            float flood = u_light.y * (0.3 + 0.7 * (1.0 - smoothstep(-0.3, 0.6, h)));
            material.diffuse = base * u_light.x * u_tint + base * flood * vec3(1.0, 0.8, 0.58);
          }
          material.emissive = vec3(0.0);
          material.alpha = 1.0;
        }
      `,
    });
    this.detach = this.attachInput(viewer.canvas);
  }

  /** Whether this aircraft gets the 3D flight deck (airliners) rather than the HUD overlay. */
  supports(a: LiveAircraft): boolean {
    return !this.failed && DECK_CLASSES.has(a.modelClass);
  }

  private ensureModel(): boolean {
    if (this.model?.ready) return true;
    if (this.failed || this.loading) return false;
    this.loading = Model.fromGltfAsync({
      url: MODEL_URL,
      shadows: ShadowMode.DISABLED,
      show: false,
      customShader: this.shader,
      // The deck sits inside the (hidden) aircraft; never fade or cull it as a distant object.
      cull: false,
    })
      .then((m) => {
        // The deck is unlit (its own shader paints it), so do not work out the light of the sky for it.
        m.environmentMapManager.enabled = false;
        this.viewer.scene.primitives.add(m);
        this.model = m;
      })
      .catch((e) => {
        console.warn('[cockpit] model failed to load; using the HUD', e);
        this.failed = true;
      });
    return false;
  }

  /**
   * Place the deck and the camera for this frame. Returns false while the model is still loading (or this aircraft
   * has no deck), so the caller can fall back to the plain cockpit camera.
   */
  update(f: FrameAircraft, now: number): boolean {
    if (!this.supports(f.a) || !this.ensureModel() || !this.model) {
      this.setActive(false);
      return false;
    }
    if (this.hex !== f.a.hex) {
      this.hex = f.a.hex;
      this.recentre();
      this.sidestick = undefined;
    }
    this.setActive(true);
    const model = this.model;
    const e = modelEntry(f.a.modelId);
    const l = e.lights;
    // Fit the deck to the fuselage: its centre height and radius from the beacon lights (0.25 m off the skin).
    const yc = l ? (l.top[2] + l.belly[2]) / 2 : e.height * 0.32;
    const R = l ? Math.max(1.2, (l.top[2] - l.belly[2]) / 2 - 0.25) : e.length * 0.05;
    const s = clamp(R / DESIGN_RADIUS, 0.85, 1.25);
    const eyeFwd = e.length / 2 - NOSE_AHEAD_OF_EYE * s - 0.4;
    const eyeUp = yc + CENTRE_BELOW_EYE * s;

    const p = f.pose;
    aircraftModelMatrix(f.position, p.heading, p.pitch, p.roll, scratchM);
    // A little life: airframe buzz on the ground, light bumps low down.
    const t = now / 1000;
    const rough = p.altFt === null ? clamp(p.gsKt / 60, 0, 1) * 0.6 : clamp(1 - (p.altFt ?? 0) / 12_000, 0, 1) * 0.35;
    const shake = rough * (Math.sin(t * 13.1) * 0.6 + Math.sin(t * 7.3 + 1.7) * 0.4) * 0.004;
    Matrix4.multiplyByTranslation(scratchM, Cartesian3.fromElements(eyeFwd, 0, eyeUp + shake, scratchV), scratchM2);
    Matrix4.multiplyByUniformScale(scratchM2, s, model.modelMatrix);
    model.show = true;

    const sticks = hasSidestick(f.a.state.type);
    if (sticks !== this.sidestick) {
      this.sidestick = sticks;
      for (const [name, show] of [
        ['stick_cpt', sticks],
        ['stick_fo', sticks],
        ['yoke_cpt', !sticks],
        ['yoke_fo', !sticks],
        ['seat_cpt', false],
      ] as const) {
        const node = model.getNode(name);
        if (node) node.show = show;
      }
    }

    // Camera at the captain's eye, looking where the user points it.
    const eye = Matrix4.multiplyByPoint(model.modelMatrix, Cartesian3.fromElements(0, CAPTAIN_LEFT, 0, scratchV), scratchV);
    const yaw = CesiumMath.toRadians(this.yaw);
    const pitch = CesiumMath.toRadians(this.pitch);
    const dirLocal = Cartesian3.fromElements(Math.cos(pitch) * Math.cos(yaw), Math.cos(pitch) * Math.sin(yaw), Math.sin(pitch), scratchDir);
    const upLocal = Cartesian3.fromElements(-Math.sin(pitch) * Math.cos(yaw), -Math.sin(pitch) * Math.sin(yaw), Math.cos(pitch), scratchUp);
    const dir = Cartesian3.normalize(Matrix4.multiplyByPointAsVector(scratchM, dirLocal, dirLocal), dirLocal);
    const up = Cartesian3.normalize(Matrix4.multiplyByPointAsVector(scratchM, upLocal, upLocal), upLocal);
    const camera = this.viewer.camera;
    camera.lookAtTransform(Matrix4.IDENTITY);
    camera.setView({ destination: eye, orientation: { direction: dir, up } });
    const fr = camera.frustum;
    if (fr instanceof PerspectiveFrustum) {
      fr.fov = CesiumMath.toRadians(this.fov);
      fr.near = 0.05;
    }

    this.updateLight(f, now);
    if (now - this.lastDraw > this.drawMs) {
      this.lastDraw = now;
      this.displays.draw(this.data(f, now), now);
      const tex = (this.shader as unknown as { _textureManager?: { getTexture(id: string): { copyFrom(o: { source: HTMLCanvasElement }): void } | undefined } })._textureManager?.getTexture('u_screens');
      tex?.copyFrom({ source: this.displays.canvas });
    }
    return true;
  }

  /** Leave the cockpit: hide the deck. */
  deactivate() {
    this.setActive(false);
    this.hex = undefined;
  }

  private setActive(on: boolean) {
    if (!on && this.model) this.model.show = false;
    if (on === this.active) return;
    this.active = on;
    cockpit3d.value = on;
  }

  recentre() {
    this.yaw = 0;
    this.pitch = DEFAULT_PITCH;
    this.fov = DEFAULT_FOV;
  }

  /** Daylight through the windows follows the sun; after dark the flood lights and displays carry the deck. */
  private updateLight(f: FrameAircraft, now: number) {
    if (now - this.lastLight < 500) return;
    this.lastLight = now;
    const elev = solarElevationDeg(f.pose.lat, f.pose.lon, sceneNowMs());
    const tone = skyTone(elev);
    // Daylight inside follows outside brightness, but falls much faster through twilight (small windows).
    const day = elev > 6 ? 1 : elev > -6 ? 0.06 + 0.94 * ((elev + 6) / 12) ** 1.6 : 0.04;
    const night = clamp((4 - elev) / 10, 0, 1);
    this.light.x = day * 1.15;
    // Night cruise: panel flood turned well down, so the displays carry the deck (and the eye keeps its night vision).
    this.light.y = night * 0.12;
    this.light.z = 0.92 - night * 0.3;
    this.tint.x = tone.tint[0];
    this.tint.y = tone.tint[1];
    this.tint.z = tone.tint[2];
    this.shader.setUniform('u_light', this.light);
    this.shader.setUniform('u_tint', this.tint);
  }

  private data(f: FrameAircraft, now: number): CockpitData {
    const a = f.a;
    const p = f.pose;
    const tp = this.phases.get(a.hex);
    const info = flightInfo.value[a.hex];
    const fi = info && info !== 'loading' && info !== 'error' ? info : undefined;
    let dest: CockpitWaypoint | undefined;
    const d = fi?.destination;
    const o = fi?.origin;
    // Schedule routes come by callsign and are sometimes stale: skip a destination the aircraft is not flying to
    // (the same test as the info panel's), rather than draw a leg to the wrong airport.
    const offRoute = routeFit(o, d, { lat: p.lat, lon: p.lon, heading: p.heading, gsKt: a.state.gs ?? p.gsKt, onGround: !!a.state.onGround }) === 'off_route';
    if (d?.lat !== undefined && d?.lon !== undefined && !offRoute) {
      dest = {
        code: d.icao ?? d.iata ?? 'DEST',
        brg: bearingDeg(p.lat, p.lon, d.lat, d.lon),
        distNm: haversineM(p.lat, p.lon, d.lat, d.lon) / NM_TO_M,
      };
    }
    if (now - this.lastTraffic > 1000) {
      this.lastTraffic = now;
      this.traffic = this.nearbyTraffic(a, p.lat, p.lon, p.altFt ?? 0);
      const idx = this.phases.airportIndex;
      this.airports = idx
        ? idx
            .within(p.lat, p.lon, 90 * NM_TO_M)
            .filter((x) => x.airport.kind !== 'S')
            .slice(0, 12)
            .map((x) => ({ code: x.airport.ident, brg: bearingDeg(p.lat, p.lon, x.airport.lat, x.airport.lon), distNm: x.distM / NM_TO_M }))
        : [];
    }
    const w = focusWeather.value?.info;
    return {
      pose: p,
      callsign: a.state.callsign,
      type: a.state.type,
      phase: tp?.phase,
      aglFt: tp?.aglFt,
      onGround: a.state.onGround,
      origin: offRoute ? undefined : fi?.origin?.icao,
      dest,
      airports: this.airports,
      traffic: this.traffic,
      utcMs: sceneNowMs(),
      wind: w?.windDir !== undefined && w.windKt !== undefined && (p.altFt ?? 0) < 6000 ? { dir: w.windDir, kt: w.windKt } : undefined,
    };
  }

  private nearbyTraffic(self: LiveAircraft, lat: number, lon: number, altFt: number): CockpitTraffic[] {
    const out: CockpitTraffic[] = [];
    const dLat = 1.4;
    const dLon = 1.4 / Math.max(0.2, Math.cos((lat * Math.PI) / 180));
    for (const o of this.store.map.values()) {
      if (o === self) continue;
      const s = o.state;
      if (Math.abs(s.lat - lat) > dLat || Math.abs(s.lon - lon) > dLon) continue;
      const alt = s.onGround ? null : (s.altBaro ?? s.altGeom);
      if (alt == null) continue;
      const rel = alt - altFt;
      if (Math.abs(rel) > 9900) continue;
      const distNm = haversineM(lat, lon, s.lat, s.lon) / NM_TO_M;
      if (distNm > 80) continue;
      out.push({ brg: bearingDeg(lat, lon, s.lat, s.lon), distNm, relFt: rel, vrateFpm: s.vrate ?? 0 });
    }
    return out.sort((x, y) => x.distNm - y.distNm).slice(0, 24);
  }

  // ── Look around: drag / arrows to look, wheel / pinch to zoom, double-click / Home to recentre ─────────────────────

  private attachInput(el: HTMLCanvasElement): () => void {
    const down = (e: PointerEvent) => {
      if (!this.active) return;
      this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (this.pointers.size === 2) this.pinch = this.pinchDist();
    };
    const move = (e: PointerEvent) => {
      if (!this.active) return;
      const prev = this.pointers.get(e.pointerId);
      if (!prev) return;
      if (this.pointers.size >= 2) {
        this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
        const d = this.pinchDist();
        if (this.pinch && d) this.fov = clamp(this.fov * (this.pinch / d), 28, 95);
        this.pinch = d;
        return;
      }
      // Degrees per pixel follow the field of view, so the deck stays under the finger.
      const k = this.fov / Math.max(320, el.clientWidth);
      this.yaw = clamp(this.yaw + (e.clientX - prev.x) * k, -150, 150);
      this.pitch = clamp(this.pitch + (e.clientY - prev.y) * k, -65, 60);
      this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    };
    const up = (e: PointerEvent) => {
      this.pointers.delete(e.pointerId);
      if (this.pointers.size < 2) this.pinch = undefined;
    };
    const wheel = (e: WheelEvent) => {
      if (!this.active) return;
      this.fov = clamp(this.fov * Math.exp(e.deltaY * 0.0012), 28, 95);
    };
    const dbl = () => {
      if (this.active) this.recentre();
    };
    // Keyboard: arrows look around, Home recentres (not while typing in a field).
    const key = (e: KeyboardEvent) => {
      if (!this.active || e.altKey || e.ctrlKey || e.metaKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      const step = e.shiftKey ? 15 : 5;
      if (e.key === 'ArrowLeft') this.yaw = clamp(this.yaw + step, -150, 150);
      else if (e.key === 'ArrowRight') this.yaw = clamp(this.yaw - step, -150, 150);
      else if (e.key === 'ArrowUp') this.pitch = clamp(this.pitch + step, -65, 60);
      else if (e.key === 'ArrowDown') this.pitch = clamp(this.pitch - step, -65, 60);
      else if (e.key === 'Home') this.recentre();
      else return;
      e.preventDefault();
    };
    el.addEventListener('pointerdown', down);
    addEventListener('pointermove', move);
    addEventListener('pointerup', up);
    addEventListener('pointercancel', up);
    el.addEventListener('wheel', wheel, { passive: true });
    el.addEventListener('dblclick', dbl);
    addEventListener('keydown', key);
    return () => {
      el.removeEventListener('pointerdown', down);
      removeEventListener('pointermove', move);
      removeEventListener('pointerup', up);
      removeEventListener('pointercancel', up);
      el.removeEventListener('wheel', wheel);
      el.removeEventListener('dblclick', dbl);
      removeEventListener('keydown', key);
    };
  }

  private pinchDist(): number | undefined {
    const pts = [...this.pointers.values()];
    if (pts.length < 2) return undefined;
    return Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
  }

  destroy() {
    this.detach();
    if (this.model) this.viewer.scene.primitives.remove(this.model);
  }
}
