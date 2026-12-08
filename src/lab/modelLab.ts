/**
 * Model lab (dev only, /model-lab.html): one aircraft drawn by the app's own viewer and model pool, with fixed
 * camera views, so model changes can be judged as they really look. Driven from the console or a script:
 *   await lab.show('a20n', 'nose', { callsign: 'IGO123', hour: 15.5, night: 0, gear: true })
 */
import { Cartesian3, JulianDate, Matrix4, Math as CesiumMath, ClockStep } from 'cesium';
import { createViewer } from '../scene/viewer';
import { ModelPool } from '../scene/modelPool';
import { modelEntry } from '../../shared/aircraftModels';
import { aircraftModelMatrix } from '../scene/orientation';
import type { FrameAircraft } from '../scene/aircraftLayer';

type View = 'nose' | 'front' | 'side' | 'win' | 'rear' | 'top' | 'far';

const viewer = createViewer({ container: document.getElementById('lab')! });
const scene = viewer.scene;
scene.fog.enabled = false;
viewer.clock.shouldAnimate = false;
viewer.clock.clockStep = ClockStep.TICK_DEPENDENT;
const pool = new ModelPool(scene);
pool.maxModels = 1;

const LON = 77.1;
const LAT = 28.55;
const HEIGHT = 2500;
const position = Cartesian3.fromDegrees(LON, LAT, HEIGHT);
const matrix = aircraftModelMatrix(position, 0, 0, 0);

let frame: FrameAircraft | undefined;
let gear = false;

function setTime(hourUtc: number) {
  const d = new Date(Date.UTC(2026, 11, 8, 0, 0, 0) + hourUtc * 3600_000);
  viewer.clock.currentTime = JulianDate.fromDate(d);
}

/** Camera eye and target in the model frame: x forward, y left, z up (m). */
function cameraFor(view: View, L: number, span: number, h: number): { eye: [number, number, number]; at: [number, number, number] } {
  const nose = L / 2;
  const zc = h * 0.22;
  const R = Math.max(1.2, L * 0.05);
  switch (view) {
    case 'nose':
      return { eye: [nose + R * 2.6, R * 3.4, zc + R * 1.3], at: [nose - R * 1.4, 0, zc + R * 0.25] };
    case 'front':
      return { eye: [nose + R * 6, 0, zc + R * 0.5], at: [nose, 0, zc + R * 0.2] };
    case 'side':
      return { eye: [0, L * 1.05, zc + L * 0.05], at: [0, 0, zc] };
    case 'win':
      return { eye: [nose - L * 0.25, R * 4.2, zc + R * 0.7], at: [nose - L * 0.32, 0, zc + R * 0.4] };
    case 'rear':
      return { eye: [-L * 0.62, span * 0.55, zc + L * 0.12], at: [0, 0, zc] };
    case 'top':
      return { eye: [L * 0.35, L * 0.5, zc + L * 0.55], at: [0, 0, zc] };
    case 'far':
      return { eye: [L * 1.6, L * 2.4, zc + L * 0.6], at: [0, 0, zc] };
  }
}

function placeCamera(view: View, id: string) {
  const e = modelEntry(id);
  const { eye, at } = cameraFor(view, e.length, e.span, e.height);
  const eyeW = Matrix4.multiplyByPoint(matrix, new Cartesian3(...eye), new Cartesian3());
  const atW = Matrix4.multiplyByPoint(matrix, new Cartesian3(...at), new Cartesian3());
  const dir = Cartesian3.normalize(Cartesian3.subtract(atW, eyeW, new Cartesian3()), new Cartesian3());
  const upW = Cartesian3.normalize(eyeW, new Cartesian3());
  const right = Cartesian3.normalize(Cartesian3.cross(dir, upW, new Cartesian3()), new Cartesian3());
  const up = Cartesian3.cross(right, dir, new Cartesian3());
  scene.camera.setView({ destination: eyeW, orientation: { direction: dir, up } });
  scene.camera.frustum.near = 0.2;
  (scene.camera.frustum as { fov?: number }).fov = CesiumMath.toRadians(view === 'front' ? 40 : 50);
}

function tick() {
  if (frame) pool.update([frame], null, null);
}

viewer.scene.preRender.addEventListener(tick);
pool.gearDown = () => gear;

const lab = {
  async show(id: string, view: View = 'nose', opts: { callsign?: string; hour?: number; night?: number; gear?: boolean } = {}) {
    gear = opts.gear ?? false;
    setTime(opts.hour ?? 9.5);
    pool.night = opts.night ?? 0;
    const hex = `lab${id}`;
    frame = {
      a: { hex, modelId: id, state: { callsign: opts.callsign ?? '' } } as unknown as FrameAircraft['a'],
      pose: { lat: LAT, lon: LON, altFt: 8000, heading: 0, pitch: 0, roll: 0, gsKt: 250, vrateFpm: 0 } as FrameAircraft['pose'],
      position,
      height: HEIGHT,
      dist: 80,
    };
    placeCamera(view, id);
    // Render until the model is loaded and drawn, then a few more frames for textures.
    let shown = 0;
    for (let i = 0; i < 600 && shown < 12; i++) {
      viewer.render();
      if (pool.update([frame], null, null).has(hex)) shown++;
      await new Promise((r) => setTimeout(r, 16));
    }
    for (let i = 0; i < 20; i++) {
      viewer.render();
      await new Promise((r) => setTimeout(r, 16));
    }
    return shown >= 12;
  },
};

(window as unknown as { lab: typeof lab }).lab = lab;
(window as unknown as { labReady: boolean }).labReady = true;
