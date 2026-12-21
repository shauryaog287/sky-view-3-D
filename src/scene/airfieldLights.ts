import { BillboardCollection, BlendOption, Cartesian3, Color, Matrix4, NearFarScalar, Transforms, type Billboard, type Scene } from 'cesium';
import { toLatLon } from '../../shared/airport3d';
import { LIGHT, LIGHT_RGB, papiColour, type AirfieldLighting } from '../../shared/airportLights';

let sprite: HTMLCanvasElement | undefined;
/**
 * Give a light its picture, a soft glow. The name matters: Cesium keeps one copy per name, and a nameless picture is
 * stored again for every light (8,400 copies for one big airport, which froze the page for seconds).
 */
export function setGlow(b: Billboard) {
  b.setImage('glow', glowSprite());
}

/** Soft glow: a bright core with a wide falloff, tinted per light. */
function glowSprite(): HTMLCanvasElement {
  if (sprite) return sprite;
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d')!;
  const grad = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  // Gaussian-like falloff in many small steps (no visible rings when the sprite is drawn large).
  for (let i = 0; i <= 16; i++) {
    const r = i / 16;
    const a = r < 0.14 ? 1 : Math.exp(-((r - 0.14) ** 2) / 0.035) * (1 - r);
    grad.addColorStop(r, `rgba(255,255,255,${a.toFixed(3)})`);
  }
  g.fillStyle = grad;
  g.fillRect(0, 0, 64, 64);
  return (sprite = c);
}

const SIZE_PX = [0, 8, 11, 20];
const SCALE = new NearFarScalar(80, 2.0, 12_000, 0.55);
const FADE = new NearFarScalar(4000, 1, 48_000, 0.12);
/** Pull the sprite towards the eye so the ground does not cut the lower half of the glow. */
const EYE_OFFSET = new Cartesian3(0, 0, -3);
const COLORS = LIGHT_RGB.map(([r, g, b]) => Color.fromBytes(r, g, b, 255));
const scratch = new Cartesian3();
const FLASH_ON = 0.14;
/** Lights made or changed per frame. */
const PER_FRAME = 1000;

/**
 * Renders one airport's lighting layout (shared/airportLights.ts) as glow sprites and keeps the dynamic parts alive:
 * direction-dependent colours (threshold green/red, caution amber, centreline red), sequenced approach flashers,
 * the tower beacon, and PAPI units that turn white/red with the camera's glide angle.
 */
export class AirfieldLightSet {
  private readonly collections: BillboardCollection[] = [];
  private readonly bbs: Billboard[] = [];
  private readonly toLocal: Matrix4;
  private readonly side: number[];
  private readonly byRunway: number[][];
  /** Lights belonging to no runway (taxiways, stands, masts). */
  private readonly loose: number[] = [];
  private readonly flashing: number[] = [];
  private readonly papi: number[] = [];
  private night = true;
  private readonly centre: Cartesian3;
  /** Lights still to be made, or to be shown differently. */
  private readonly todo: number[][] = [];

  constructor(
    private readonly scene: Scene,
    private readonly layout: AirfieldLighting,
    private readonly origin: [number, number],
    private readonly baseM: number,
  ) {
    this.centre = Cartesian3.fromDegrees(origin[1], origin[0], baseM);
    this.toLocal = Matrix4.inverseTransformation(Transforms.eastNorthUpToFixedFrame(this.centre), new Matrix4());
    this.side = layout.runways.map(() => 0);
    this.byRunway = layout.runways.map(() => []);
    layout.lights.forEach((l, i) => {
      (l.rw >= 0 ? this.byRunway[l.rw] : this.loose).push(i);
      if (l.period > 0) this.flashing.push(i);
      if (l.papi >= 0) this.papi.push(i);
    });
    this.redo(layout.lights.map((_, i) => i));
  }

  get count(): number {
    return this.layout.lights.length;
  }

  /** Night shows everything; by day only the PAPIs and approach flashers. */
  setNight(night: boolean) {
    if (night === this.night) return;
    this.night = night;
    this.redo(this.loose);
    this.byRunway.forEach((l) => this.redo(l));
  }

  /** A big airport has 8,000 lights, and changing them all in one frame would hold it up for a quarter of a second. */
  private redo(lights: readonly number[]) {
    for (let i = 0; i < lights.length; i += PER_FRAME) this.todo.push(lights.slice(i, i + PER_FRAME));
  }

  /** Per frame: `t` in seconds, camera position in world coordinates. */
  update(t: number, cameraWC: Cartesian3) {
    const near = Cartesian3.distanceSquared(cameraWC, this.centre) <= 70_000 ** 2;
    for (const c of this.collections) c.show = near;
    if (!near) return;
    const cam = Matrix4.multiplyByPoint(this.toLocal, cameraWC, scratch);
    const { lights, runways } = this.layout;
    runways.forEach((r, k) => {
      const s = (cam.x - r.mx) * r.ax + (cam.y - r.my) * r.ay < 0 ? 1 : 2;
      if (s === this.side[k]) return;
      this.side[k] = s;
      if (this.bbs.length) this.redo(this.byRunway[k]);
    });
    const next = this.todo.shift();
    if (next) {
      // The first round goes through the lights in order and makes them.
      if (this.bbs.length < lights.length) this.make(next);
      for (const i of next) this.set(i);
    }
    for (const i of this.flashing) {
      const l = lights[i];
      const c = this.colour(i);
      const phase = (t / l.period + l.phase) % 1;
      if (this.bbs[i]) this.bbs[i].show = c !== LIGHT.OFF && (this.night || l.day) && phase < FLASH_ON;
    }
    for (const i of this.papi) {
      const l = lights[i];
      const b = this.bbs[i];
      if (!b) continue;
      // Visible from its own approach side only, within ~20 km.
      const mine = this.side[l.rw] === (l.end === 0 ? 1 : 2);
      const dist = Math.hypot(cam.x - l.x, cam.y - l.y);
      if (!mine || dist > 20_000) {
        b.show = false;
        continue;
      }
      const angle = (Math.atan2(cam.z - l.z, Math.max(dist, 1)) * 180) / Math.PI;
      b.show = true;
      b.color = COLORS[papiColour(l.papi, angle)];
    }
  }

  /** The colour a light shows towards the camera's side of its runway. */
  private colour(i: number) {
    const l = this.layout.lights[i];
    return l.rw < 0 || this.side[l.rw] === 1 ? l.a : l.b;
  }

  private set(i: number) {
    const l = this.layout.lights[i];
    // Flashing lights and PAPIs are set in every frame.
    if (l.period > 0 || l.papi >= 0) return;
    const c = this.colour(i);
    const b = this.bbs[i];
    b.show = c !== LIGHT.OFF && (this.night || l.day);
    if (c !== LIGHT.OFF) b.color = COLORS[c];
  }

  /** Each round gets a collection of its own: Cesium writes a collection out afresh when something is added to it. */
  private make(lights: readonly number[]) {
    const collection = this.scene.primitives.add(new BillboardCollection({ scene: this.scene, blendOption: BlendOption.TRANSLUCENT })) as BillboardCollection;
    this.collections.push(collection);
    for (const i of lights) {
      const l = this.layout.lights[i];
      const ll = toLatLon(this.origin, l.x, l.y);
      const px = SIZE_PX[l.size];
      const b = collection.add({
        position: Cartesian3.fromDegrees(ll.lon, ll.lat, this.baseM + l.z),
        width: px,
        height: px,
        color: COLORS[l.a || l.b],
        scaleByDistance: SCALE,
        translucencyByDistance: FADE,
        eyeOffset: EYE_OFFSET,
        show: false,
      });
      setGlow(b);
      this.bbs.push(b);
    }
  }

  destroy() {
    for (const c of this.collections) this.scene.primitives.remove(c);
  }
}
