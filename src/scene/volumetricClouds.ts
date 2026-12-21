import * as Cesium from 'cesium';
import {
  Cartesian2,
  Cartesian3,
  Color,
  Cartesian4,
  Matrix3,
  PostProcessStage,
  PostProcessStageComposite,
  PostProcessStageSampleMode,
  Simon1994PlanetaryPositions,
  Transforms,
  type Viewer,
} from 'cesium';
import { LOCAL_CLOUDS, MAX_VOLUME_LAYERS, cloudFadeForHeight, cloudSeed, mapSeeThrough, type DeckLight, type VolumeLayer } from '../../shared/clouds';
import { CLOUD_LEVELS, CloudBudget } from '../../shared/cloudBudget';
import { backgroundPrograms } from './backgroundPrograms';
import { SceneWorker } from './sceneWorker';
import { sceneNowMs } from './sceneTime';

/** Cesium's 3D texture and sampler are exported at run time but missing from its type definitions. */
type CesiumInternals = {
  Texture3D: new (o: object) => { destroy(): void };
  Sampler: new (o: object) => object;
  TextureWrap: { REPEAT: number };
  TextureMinificationFilter: { LINEAR: number };
  TextureMagnificationFilter: { LINEAR: number };
};
const C = Cesium as unknown as CesiumInternals;

const NOISE_SIZE = 64;
const ORIGIN_RESET_M = 600_000;

/** Ray-march budget per quality level: steps through a layer, and toward the sun from each step. */
export interface CloudQuality {
  steps: number;
  lightSteps: number;
  /** How many pixels to march at most, however big the screen is (the result is scaled up to it). */
  pixels: number;
}

/**
 * Volumetric clouds: real 3D cloud bodies, ray-marched in a full-screen pass and lit by the sun.
 *
 * Every reported layer is a slab between its base and top around the weather point. A view ray is traced through each
 * slab it crosses; at each step the cloud density comes from a tiling 3D noise texture (billowy Perlin-Worley shapes
 * eroded at the edges by finer cellular noise), shaped by the kind of cloud (flat-based heaps, flat sheets, towers
 * with anvils, streaky cirrus) and thinned by the reported cover. Each step is lit by:
 *  - sunlight that survives the trip through the cloud toward the sun (a short march toward it), with a few octaves
 *    of multiple scattering so the inside of a thick cloud is not black;
 *  - a forward-scattering phase (bright silver linings looking toward the sun) and a little back-scattering;
 *  - blue sky light, dimmer near the cloud base, so bases are grey and tops bright.
 * Clouds drift with the wind, cast soft shadows on the ground, and fade into the horizon haze with distance.
 *
 * Weather is one place's report, so the clouds fill a region around that place (LOCAL_CLOUDS) and fade away as the
 * camera climbs into space: no planet-wide white-out.
 *
 * Also paints the sunrise / sunset sky (the plain atmosphere lacks its colours) when the camera is low.
 */
export class VolumetricClouds {
  private readonly stage: PostProcessStageComposite;
  /** The pass that marches the clouds. */
  private readonly render: PostProcessStage;
  private noise?: { destroy(): void };
  private noiseData?: Uint8Array;
  private noiseStarted = false;
  private readonly camPos = new Cartesian3();
  private readonly camDir = new Cartesian3();
  private readonly camUp = new Cartesian3();
  private readonly camRight = new Cartesian3();
  private readonly up = new Cartesian3();
  private readonly tan = new Cartesian2();
  private readonly anchor = new Cartesian3();
  /** The noise is laid out from a fixed origin, so the clouds stay put when the weather point moves along a flight. */
  private readonly origin = new Cartesian3();
  private hasOrigin = false;
  private readonly anchorXY = new Cartesian2();
  private readonly east = new Cartesian3(1, 0, 0);
  private readonly north = new Cartesian3(0, 1, 0);
  private surfR = 6_371_000;
  private readonly la = Array.from({ length: MAX_VOLUME_LAYERS }, () => new Cartesian4());
  private readonly lb = Array.from({ length: MAX_VOLUME_LAYERS }, () => new Cartesian4());
  private readonly lc = Array.from({ length: MAX_VOLUME_LAYERS }, () => new Cartesian4());
  private readonly sunDir = new Cartesian3(0, 0, 1);
  private readonly rot = new Matrix3();
  private readonly sun = new Cartesian3(1, 1, 1);
  private readonly ambient = new Cartesian3(0.5, 0.55, 0.65);
  private readonly hazeSun = new Cartesian3(0.9, 0.9, 0.95);
  private readonly hazeAway = new Cartesian3(0.75, 0.8, 0.9);
  private readonly zenith = new Cartesian3(0.24, 0.48, 0.84);
  private skyAlpha = 0;
  private skyFade = 1;
  private fade = 0;
  private dip = 0;
  private readonly wind = new Cartesian2();
  private windEast = 0;
  private windNorth = 0;
  private layers: VolumeLayer[] = [];
  private hasAnchor = false;
  private allowed = true;
  private quality: CloudQuality = { steps: 40, lightSteps: 4, pixels: 230_000 };
  private lastMs = 0;
  /** Cuts the march short, or the clouds altogether, on devices that cannot keep up. */
  private budget = new CloudBudget();
  /** Eases the clouds in once they can be drawn, and out and in again when the budget turns them off and on. */
  private shown = 0;
  /** Random start in the cloud field, so every place and hour has its own sky. */
  private readonly seed = new Cartesian3();
  /** The free map is shown (not the view from or of a followed plane): never let an overcast hide the ground. */
  mapView = true;
  private see = 0;
  /** Share of the half-size target's width and height that is marched. */
  private res = 1;
  /** Share of its full width and height that the whole 3D view is drawn at now. The clouds follow. */
  sharpness = 1;
  /** That is being adjusted at the moment: judge what the clouds cost afterwards. */
  hold = false;
  private onScreen = false;

  constructor(private readonly viewer: Viewer) {
    const uniforms: Record<string, () => unknown> = {
      u_noise: () => this.noise,
      u_camPos: () => this.camPos,
      u_camDir: () => this.camDir,
      u_camUp: () => this.camUp,
      u_camRight: () => this.camRight,
      u_up: () => this.up,
      u_tan: () => this.tan,
      u_origin: () => this.origin,
      u_anchorXY: () => this.anchorXY,
      u_east: () => this.east,
      u_north: () => this.north,
      u_surfR: () => this.surfR,
      u_rIn: () => LOCAL_CLOUDS.innerM,
      u_rOut: () => LOCAL_CLOUDS.outerM,
      u_wind: () => this.wind,
      u_fade: () => this.fade,
      u_seed: () => this.seed,
      u_see: () => this.see,
      u_res: () => this.res,
      u_steps: () => Math.max(12, Math.round(this.quality.steps * Math.sqrt(this.share()))),
      u_lightSteps: () => Math.max(2, Math.round(this.quality.lightSteps * Math.sqrt(this.share()))),
      u_sunDir: () => this.sunDir,
      u_sunCol: () => this.sun,
      u_ambCol: () => this.ambient,
      u_hazeSun: () => this.hazeSun,
      u_hazeAway: () => this.hazeAway,
      u_zenith: () => this.zenith,
      u_skyAlpha: () => this.skyAlpha * this.skyFade,
      u_dip: () => this.dip,
    };
    for (let i = 0; i < MAX_VOLUME_LAYERS; i++) {
      uniforms[`u_l${i}a`] = () => this.la[i];
      uniforms[`u_l${i}b`] = () => this.lb[i];
      uniforms[`u_l${i}c`] = () => this.lc[i];
    }
    // Clouds are soft: march them at half resolution (a quarter of the pixels), then blend over the full-size scene.
    // A copy of the scene goes first, so the blend can read it by name after the cloud pass has replaced the chain's
    // colour.
    const copy = new PostProcessStage({ name: 'sv_clouds_scene', fragmentShader: COPY });
    const render = new PostProcessStage({
      name: 'sv_clouds_render',
      fragmentShader: SHADER,
      uniforms,
      textureScale: 0.5,
      // While its program is still compiling nothing is drawn here, and this is what gets blended over the scene: no
      // clouds. (Cesium's own choice is solid black, which blacked out the whole view for seconds on slower devices.)
      clearColor: new Color(0, 0, 0, 0),
    });
    const blend = new PostProcessStage({
      name: 'sv_clouds_blend',
      fragmentShader: BLEND,
      uniforms: { sceneTexture: 'sv_clouds_scene', u_res: () => this.res },
      sampleMode: PostProcessStageSampleMode.LINEAR,
    });
    this.stage = new PostProcessStageComposite({ name: 'sv_clouds', stages: [copy, render, blend] });
    this.stage.enabled = false;
    // Its program takes a second or two to compile. Until then the pass is left out: the sky without clouds.
    this.render = render;
    backgroundPrograms(viewer.scene).mayWait(render);
  }

  /** Share of the full cloud work to do now (while fading out, that of the cheapest clouds). */
  private share() {
    return this.budget.share || CLOUD_LEVELS[CLOUD_LEVELS.length - 2];
  }

  /** Changes when the clouds become cheaper or richer. */
  get level() {
    return this.budget.level;
  }

  /** Clouds are on screen, and could be drawn more cheaply without leaving them out. */
  get canSpare() {
    return this.onScreen && this.budget.level < CLOUD_LEVELS.length - 2;
  }

  get postProcess() {
    return this.stage;
  }

  /** Off on the battery-saving quality, or when weather effects are turned off. */
  configure(allowed: boolean, quality: CloudQuality) {
    this.allowed = allowed;
    // A new quality preset starts afresh (settings are also re-sent when other things change).
    if (quality.steps !== this.quality.steps) this.budget = new CloudBudget();
    this.quality = quality;
  }

  /**
   * The layers to draw, around a weather point (degrees; ground height in m above the ellipsoid). Layer heights are
   * above that ground.
   */
  setLayers(layers: VolumeLayer[], at?: { lat: number; lon: number; groundM: number }) {
    this.layers = layers.slice(0, MAX_VOLUME_LAYERS);
    if (!at) {
      this.hasAnchor = false;
      return;
    }
    Cartesian3.fromDegrees(at.lon, at.lat, at.groundM, undefined, this.anchor);
    this.surfR = Cartesian3.magnitude(this.anchor);
    // Far from the noise origin its flat east / north frame would stretch the clouds: start a new field there.
    if (!this.hasOrigin || Cartesian3.distance(this.origin, this.anchor) > ORIGIN_RESET_M) {
      Cartesian3.clone(this.anchor, this.origin);
      const enu = Transforms.eastNorthUpToFixedFrame(this.origin);
      Cartesian3.fromElements(enu[0], enu[1], enu[2], this.east);
      Cartesian3.fromElements(enu[4], enu[5], enu[6], this.north);
      Cartesian2.fromElements(0, 0, this.wind);
      Cartesian3.fromArray(cloudSeed(at.lat, at.lon, sceneNowMs()), 0, this.seed);
      this.hasOrigin = true;
    }
    const rel = Cartesian3.subtract(this.anchor, this.origin, new Cartesian3());
    this.anchorXY.x = Cartesian3.dot(rel, this.east);
    this.anchorXY.y = Cartesian3.dot(rel, this.north);
    this.hasAnchor = true;
  }

  setLight(l: DeckLight) {
    Cartesian3.fromArray(l.sun, 0, this.sun);
    Cartesian3.fromArray(l.ambient, 0, this.ambient);
    Cartesian3.fromArray(l.hazeSun, 0, this.hazeSun);
    Cartesian3.fromArray(l.hazeAway, 0, this.hazeAway);
    Cartesian3.fromArray(l.zenith, 0, this.zenith);
    this.skyAlpha = l.skyAlpha;
  }

  /** Drift with the wind aloft, m/s toward the east and north. */
  setWind(eastMs: number, northMs: number) {
    this.windEast = eastMs;
    this.windNorth = northMs;
  }

  /** Per frame: camera, sun, fades and each layer's ray-sphere constants. */
  update(nowMs: number) {
    const { camera, scene } = this.viewer;
    const camH = camera.positionCartographic.height;
    const groundR = this.hasAnchor ? this.surfR : Cartesian3.magnitude(camera.positionWC) - camH;
    const camAboveGround = Cartesian3.magnitude(camera.positionWC) - groundR;
    const gapMs = this.lastMs ? nowMs - this.lastMs : 0;
    this.lastMs = nowMs;
    const dt = Math.min(1, Math.max(0, gapMs / 1000));
    const heightFade = this.hasAnchor && this.layers.length ? cloudFadeForHeight(camAboveGround) : 0;
    const ready = !!this.noise && !backgroundPrograms(scene).waiting(this.render);
    this.onScreen = this.allowed && ready && heightFade > 0.001;
    this.budget.frame(gapMs, this.onScreen && !this.hold);
    this.shown = ready && this.budget.share > 0 ? Math.min(1, this.shown + dt) : Math.max(0, this.shown - dt);
    this.fade = heightFade * this.shown;
    const see = this.mapView ? mapSeeThrough(this.layers.map((l) => l.coverage)) : 0;
    this.see += Math.min(dt, Math.max(-dt, see - this.see));
    // The twilight sky is painted for a camera near the ground, not over space.
    this.skyFade = 1 - smoothstep(40_000, 120_000, camH);
    // On from the moment there are clouds to draw, not only once they show: being on is what gets the program compiled.
    const cloudy = heightFade > 0.001 && (this.budget.share > 0 || this.shown > 0);
    const want = this.allowed && (cloudy || this.skyAlpha * this.skyFade > 0.01);
    if (want && !this.noiseStarted) this.startNoise();
    if (want && !this.noise && this.noiseData) this.createNoiseTexture();
    this.stage.enabled = want && !!this.noise;
    this.wind.x -= this.windEast * dt;
    this.wind.y -= this.windNorth * dt;
    if (!this.stage.enabled) return;

    const target = (scene.drawingBufferWidth * scene.drawingBufferHeight) / 4 / this.sharpness ** 2;
    this.res = Math.min(1, Math.sqrt((this.quality.pixels * this.share()) / Math.max(1, target)));
    Cartesian3.clone(camera.positionWC, this.camPos);
    Cartesian3.clone(camera.directionWC, this.camDir);
    Cartesian3.clone(camera.upWC, this.camUp);
    Cartesian3.clone(camera.rightWC, this.camRight);
    const camR = Cartesian3.magnitude(this.camPos);
    Cartesian3.divideByScalar(this.camPos, camR, this.up);
    const f = camera.frustum as { fovy?: number; aspectRatio?: number };
    const ty = Math.tan((f.fovy ?? 1) / 2);
    this.tan.x = ty * (f.aspectRatio ?? scene.canvas.clientWidth / Math.max(1, scene.canvas.clientHeight));
    this.tan.y = ty;
    // Sun direction in the Earth-fixed frame (the one Cesium lights the globe with).
    const time = this.viewer.clock.currentTime;
    const rot = Transforms.computeIcrfToFixedMatrix(time, this.rot) ?? Transforms.computeTemeToPseudoFixedMatrix(time, this.rot);
    Simon1994PlanetaryPositions.computeSunPositionInEarthInertialFrame(time, this.sunDir);
    Matrix3.multiplyByVector(rot, this.sunDir, this.sunDir);
    Cartesian3.normalize(this.sunDir, this.sunDir);
    // How far the horizon sits below eye level from this height.
    this.dip = Math.acos(Math.min(1, (camR - camH) / camR));
    for (let i = 0; i < MAX_VOLUME_LAYERS; i++) {
      const l = this.layers[i];
      if (!l || this.fade <= 0.001) {
        this.la[i].w = -1;
        continue;
      }
      const rb = this.surfR + l.baseM;
      const rt = this.surfR + l.topM;
      this.la[i].x = l.baseM;
      this.la[i].y = l.topM;
      this.la[i].z = l.coverage;
      this.la[i].w = l.style.kindId;
      this.lb[i].x = l.style.featureM;
      this.lb[i].y = l.style.density;
      this.lb[i].z = l.style.vScale;
      this.lb[i].w = l.style.detail;
      // camR² − R², computed in double precision: positive above the shell, negative below.
      this.lc[i].x = (camR - rb) * (camR + rb);
      this.lc[i].y = (camR - rt) * (camR + rt);
    }
  }

  private startNoise() {
    this.noiseStarted = true;
    const worker = new SceneWorker();
    void worker
      .run('cloudNoise', [NOISE_SIZE, 7])
      .then((d) => {
        this.noiseData = d;
      })
      .catch((e) => console.warn('[clouds] no noise, so no clouds', e))
      .finally(() => worker.stop());
  }

  private createNoiseTexture() {
    const context = (this.viewer.scene as unknown as { context: { webgl2: boolean } }).context;
    if (!context.webgl2) return;
    this.noise = new C.Texture3D({
      context,
      source: { width: NOISE_SIZE, height: NOISE_SIZE, depth: NOISE_SIZE, arrayBufferView: this.noiseData },
      flipY: false,
      sampler: new C.Sampler({
        wrapR: C.TextureWrap.REPEAT,
        wrapS: C.TextureWrap.REPEAT,
        wrapT: C.TextureWrap.REPEAT,
        minificationFilter: C.TextureMinificationFilter.LINEAR,
        magnificationFilter: C.TextureMagnificationFilter.LINEAR,
      }),
    });
    this.noiseData = undefined;
  }

  destroy() {
    this.viewer.scene.postProcessStages.remove(this.stage);
    this.noise?.destroy();
  }
}

function smoothstep(e0: number, e1: number, x: number) {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
}

const SHADER = /* glsl */ `
precision highp sampler3D;
uniform sampler2D depthTexture;
uniform sampler3D u_noise;
in vec2 v_textureCoordinates;
uniform float u_res;
uniform vec3 u_camPos;
uniform vec3 u_camDir;
uniform vec3 u_camUp;
uniform vec3 u_camRight;
uniform vec3 u_up;
uniform vec2 u_tan;
uniform vec3 u_origin;
uniform vec2 u_anchorXY;
uniform vec3 u_east;
uniform vec3 u_north;
uniform float u_surfR;
uniform float u_rIn;
uniform float u_rOut;
uniform vec2 u_wind;
uniform float u_fade;
uniform vec3 u_seed;
uniform float u_see;
uniform float u_steps;
uniform float u_lightSteps;
uniform vec4 u_l0a; uniform vec4 u_l0b; uniform vec4 u_l0c;
uniform vec4 u_l1a; uniform vec4 u_l1b; uniform vec4 u_l1c;
uniform vec4 u_l2a; uniform vec4 u_l2b; uniform vec4 u_l2c;
uniform vec4 u_l3a; uniform vec4 u_l3b; uniform vec4 u_l3c;
uniform vec3 u_sunDir;
uniform vec3 u_sunCol;
uniform vec3 u_ambCol;
uniform vec3 u_hazeSun;
uniform vec3 u_hazeAway;
uniform vec3 u_zenith;
uniform float u_skyAlpha;
uniform float u_dip;

// Extinction of the densest cloud, per metre.
const float SIGMA = 0.03;
const float MAX_DIST = 260000.0;
const int OFFSETS[9] = int[9](0, 7, 3, 6, 5, 2, 4, 1, 8);
// Longest stretch of one layer a ray marches through (grazing rays along a layer).
const float MAX_SPAN = 90000.0;

// The noise is a small cube that repeats. The large maps cut it at a slant whose slopes fit no whole number of cubes,
// so they never come back to the same place.
const vec2 SLANT = vec2(0.24512, 0.43016);

float sat(float x) { return clamp(x, 0.0, 1.0); }
float remap(float x, float a, float b, float c, float d) { return c + (x - a) / (b - a) * (d - c); }

// Near and far hit of a sphere around the Earth's centre: b = camR·cos(angle to up), c = camR² − R².
// No hit: y < x.
vec2 sph(float b, float c) {
  float D = b * b - c;
  if (D < 0.0) return vec2(1.0, -1.0);
  float sq = sqrt(D);
  if (b < 0.0) {
    float far = sq - b;
    return vec2(c / far, far);
  }
  float near = -(b + sq);
  return vec2(near, c / near);
}

// Where a view ray runs through the slab between two shells (cB, cT: camR² − R² of base and top). x > y: none.
vec2 slab(float b, float cB, float cT) {
  vec2 top = sph(b, cT);
  vec2 bot = sph(b, cB);
  bool hitsBase = bot.y >= bot.x && bot.x > 0.0;
  if (cT > 0.0) {
    // Above the layer: in through the top, out through the base or the top again.
    if (top.y < top.x || top.x <= 0.0) return vec2(1.0, -1.0);
    return vec2(top.x, (cB > 0.0 && hitsBase) ? bot.x : top.y);
  }
  // Below the layer: up through the base, out through the top.
  if (cB < 0.0) return vec2(bot.y, top.y);
  // Inside it.
  return vec2(0.0, hitsBase ? bot.x : top.y);
}

// How much of the cover is left at a height (h: 0 at the base, 1 at the top) for each kind: flat bases, domed tops.
float profile(float h, int kind) {
  if (kind == 0) return sat(h / 0.06) * (1.0 - h * h);
  if (kind == 6) return sat(h / 0.03) * sat((1.0 - h) / 0.12);
  if (kind == 5) return sat(h / 0.35) * sat((1.0 - h) / 0.5);
  if (kind == 3) return sat(h / 0.15) * sat((1.0 - h) / 0.6);
  return sat(h / 0.12) * sat((1.0 - h) / 0.5);
}

// Noise coordinates of a point: east / north from the weather point (drifting with the wind) and height, scaled by
// the layer's feature size; cirrus is stretched into streaks.
vec3 noiseCoord(vec3 P, float hAbs, vec4 B, int kind, out float dist) {
  vec3 rel = P - u_origin;
  vec2 xy = vec2(dot(rel, u_east), dot(rel, u_north));
  dist = length(xy - u_anchorXY);
  vec3 q = vec3((xy + u_wind) / B.x, hAbs / (B.x * B.z)) + u_seed;
  if (kind == 5) q.x *= 0.3;
  return q;
}

// Larger maps, turned against the small pattern, decide where clouds gather and clear, and a slow wave bends its rows.
vec2 turned(vec3 q) { return mat2(0.80, 0.60, -0.60, 0.80) * q.xy; }
vec3 slanted(vec2 xy, float z) { return vec3(xy, z + dot(xy, SLANT)); }
// Three smooth random numbers for every place (0..1).
vec3 rnd(ivec2 p) {
  uvec2 u = uvec2(p) * uvec2(1597334677u, 3812015801u);
  uint n = (u.x ^ u.y) * 1597334677u;
  n ^= n >> 15;
  return vec3(n * uvec3(1597334677u, 3812015801u, 2798796415u)) / 4294967295.0;
}
vec3 wander(vec2 x) {
  ivec2 i = ivec2(floor(x));
  vec2 f = fract(x);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(rnd(i), rnd(i + ivec2(1, 0)), f.x), mix(rnd(i + ivec2(0, 1)), rnd(i + ivec2(1, 1)), f.x), f.y);
}
// Where in the noise cube a place's clouds are cut from. Read straight, the cube would show as a grid of identical
// clouds every few kilometres; instead every area is moved by a random amount, sideways as well as up or down, so no
// two are alike. (Mostly sideways: a steep change up or down makes the clouds lean over.)
vec3 bent(vec3 q) {
  vec2 m = turned(q);
  q += wander(m * 0.33) * vec3(1.0, 1.0, 0.8);
  q.xy += 0.28 * sin(m.yx * vec2(0.83, 0.71) + vec2(0.0, 1.7));
  return q;
}

// Cover at a place (x) and how tall clouds grow there, as a share of the layer (y).
vec2 coverAt(vec3 q, float cover, int kind) {
  vec2 m = turned(q);
  vec4 mid = textureLod(u_noise, slanted(m * 0.19, 0.37), 0.0);
  float big = textureLod(u_noise, slanted(m.yx * vec2(0.043, -0.043) + 0.4, 0.71), 0.0).r;
  // Cloud by cloud: some grow large, some stay small, some never form.
  float own = textureLod(u_noise, slanted(m * vec2(-0.53, 0.53), 0.13), 0.0).g;
  // The numbers in both cases make the share of sky that ends up covered match the report (measured: few 20 %,
  // scattered 40 %, broken 71 %).
  float varied;
  if (kind == 0 || kind == 3) {
    // Heaps and patches gather in groups tens of kilometres wide with open sky between them; spread evenly they would
    // look like confetti from a cruising plane. A heavier cover means wider and denser groups.
    float edge = 0.685 - 0.46 * cover;
    float group = smoothstep(edge - 0.06, edge + 0.14, big * 0.65 + mid.r * 0.35);
    varied = (0.35 + 0.36 * cover) * (0.5 + own) * group;
  } else {
    varied = cover * mix(1.75, 1.25, sat((cover - 0.2) * 4.0)) * (mid.r * 0.4 + big * 0.35 + own * 0.25);
  }
  varied = mix(varied, cover, smoothstep(0.8, 0.97, cover));
  float tall = mix(0.45, 1.0, mid.g);
  if (kind != 0 && kind != 5 && kind != 6) {
    // The tops of decks swell and sag more gently, so a cloud sea seen from above has billows that catch the light.
    float swell = textureLod(u_noise, slanted(q.xy * 1.9, 0.61), 0.0).g;
    tall = mix(0.5, 1.0, mix(tall, swell, 0.6));
  }
  return vec2(sat(varied), kind == 5 ? 1.0 : tall);
}

// Clouds turn transparent as a whole far from the weather point (thinning their cover would break them into specks).
float regional(float dist) { return 1.0 - smoothstep(u_rIn, u_rOut, dist); }

// Cloud body before the edges are eroded.
float shape(vec3 q, float h, vec2 cover, int kind) {
  h /= cover.y;
  if (h >= 1.0 || h <= 0.0) return 0.0;
  float c = cover.x;
  // Towers spread out into an anvil near the tropopause.
  if (kind == 6) c = sat(c * mix(1.0, 3.0, smoothstep(0.7, 0.9, h)));
  float here = c * profile(h, kind);
  if (here < 0.004) return 0.0;
  return sat((textureLod(u_noise, q, 0.0).r - 1.0 + here) / c);
}

// Fine cellular noise eats into the edges: wisps at the base, cauliflower billows higher up.
float erode(float d, vec3 q, float h, float amount) {
  vec4 n = textureLod(u_noise, q * 4.7 + vec3(0.31, 0.17, 0.53), 0.0);
  float f = n.b * 0.6 + n.a * 0.4;
  float m = mix(f, 1.0 - f, sat(h * 3.0));
  return sat(remap(d, m * amount, 1.0, 0.0, 1.0));
}

// Optical depth from a point toward the sun, through the same layer (a few steps, growing). Over the couple of
// kilometres it covers, the Earth is flat and the cover the same, so each step costs one look at the noise.
float lightDepth(vec3 q, float h, vec2 cover, float sunUp, float thick, vec4 B, int kind, float steps) {
  vec3 dq = vec3(dot(u_sunDir, u_east), dot(u_sunDir, u_north), sunUp / B.z) / B.x;
  // Steps start short and grow; in tall towers they start no longer than in a 2.5 km layer, or a single sample
  // landing in a dense lump would cast a hard-edged black blotch.
  float stepL = min(thick, 2500.0) * 0.06 + 30.0;
  float s = 0.0;
  float od = 0.0;
  for (int j = 0; j < 8; j++) {
    if (float(j) >= steps) break;
    s += stepL;
    float hs = h + sunUp * s / thick;
    if (hs > 1.0 || hs < 0.0) break;
    od += shape(q + dq * s, hs, cover, kind) * stepL;
    stepL *= kind == 6 ? 2.2 : 1.9;
  }
  return od * B.y * SIGMA;
}

// Henyey-Greenstein phase, scaled so that scattering the same way in every direction is 1.
float hg(float c, float g) {
  float g2 = g * g;
  return (1.0 - g2) / pow(max(1.0 + g2 - 2.0 * g * c, 1e-4), 1.5);
}

// Cloud body at a distance along the view ray (0 in clear air), with the point's noise coordinates and height share.
float body(vec3 dir, float t, vec4 A, vec4 B, float thick, int kind, inout vec2 cover, inout float tCover, out vec3 P, out vec3 q, out float h) {
  P = u_camPos + dir * t;
  float hAbs = length(P) - u_surfR;
  h = (hAbs - A.x) / thick;
  float dist;
  q = noiseCoord(P, hAbs, B, kind, dist);
  if (h <= 0.0 || h >= 1.0 || dist >= u_rOut) return 0.0;
  if (abs(t - tCover) > B.x * 0.06) {
    cover = coverAt(q, A.z, kind);
    tCover = t;
  }
  q = bent(q);
  return cover.x > 0.004 ? shape(q, h, cover, kind) : 0.0;
}

// March one layer between t0 and t1: premultiplied colour and opacity; tMean: where the cloud seen is, on average.
vec4 marchLayer(vec3 dir, float t0, float t1, vec4 A, vec4 B, float jitter, out float tMean) {
  int kind = int(A.w + 0.5);
  float thick = A.y - A.x;
  float L = t1 - t0;
  // Long grazing stretches toward the horizon get up to twice the steps (only a thin band of pixels), and so do
  // tall towers, whose few big steps would otherwise show as grain.
  float steps = kind == 5 ? max(8.0, u_steps * 0.3)
    : min(127.0, u_steps * max(clamp(L / (thick * 4.0), 1.0, 2.0), clamp(thick / 2500.0, 1.0, 1.6)));
  // Short stretches (looking through a layer) get even steps; long grazing ones are spaced quadratically, fine near
  // the camera where the detail shows and long far away.
  float k2 = L > thick * 4.0 ? 2.0 : 1.0;
  float cosT = dot(dir, u_sunDir);
  // Multiple scattering: three octaves, each going further into the cloud with a wider, weaker lobe.
  vec3 phase;
  for (int o = 0; o < 3; o++) {
    float cc = o == 0 ? 1.0 : o == 1 ? 0.5 : 0.25;
    phase[o] = cc * mix(hg(cosT, 0.62 * cc), hg(cosT, -0.25 * cc), 0.28);
  }
  float powderK = 0.55 * (1.0 - sat(cosT * 0.5 + 0.5));
  float detailFar = 1.0 / 35000.0;
  float T = 1.0;
  vec3 col = vec3(0.0);
  float tw = 0.0;
  // The march crosses clear air in long strides. When one lands in cloud, it homes in on the surface between the last
  // two points and goes on from there in short steps, until it is through or nothing behind can be seen any more.
  float grazing = k2 > 1.5 ? 1.0 : 0.0;
  float fine = ((kind == 6 ? 150.0 : 90.0) + 0.004 * t0) / B.y * max(1.0, 40.0 / u_steps);
  float last = t0;
  // A camera inside the layer may be inside a cloud: start with a short step, whatever the ray's length.
  float t = t0 + (t0 > 0.0 ? (L / steps) * mix(1.0, 1.0 / steps, grazing) : fine) * jitter;
  // That start is nearly the same for all pixels, so their strides differ instead: in step, they would draw stripes on
  // distant towers.
  float stride = t0 > 0.0 ? 1.0 : 0.6 + 0.8 * jitter;
  bool inside = false;
  int clear = 0;
  // The cover changes slowly, so it is looked up again only every so often.
  vec2 cover = vec2(0.0);
  float tCover = -1e9;
  for (int i = 0; i < 160; i++) {
    if (t >= t1) break;
    vec3 P;
    vec3 q;
    float h;
    float d = body(dir, t, A, B, thick, kind, cover, tCover, P, q, h);
    if (d <= 0.002) {
      clear++;
      if (inside && clear < 3) {
        t += fine;
        continue;
      }
      inside = false;
      last = t;
      t += max(fine, stride * mix(L, 2.0 * sqrt(L * max(t - t0, L / (steps * steps))), grazing) / steps);
      continue;
    }
    clear = 0;
    if (!inside) {
      inside = true;
      if (t - last > fine * 1.5) {
        float lo = last;
        float hi = t;
        for (int r = 0; r < 4; r++) {
          float mid = 0.5 * (lo + hi);
          if (body(dir, mid, A, B, thick, kind, cover, tCover, P, q, h) > 0.002) hi = mid;
          else lo = mid;
        }
        t = lo + fine * jitter;
        // Look the cover up again right here: one from some way off would differ with where the strides happened to
        // land, and draw rings on the cloud.
        tCover = -1e9;
        continue;
      }
    }
    float dt = min(fine, t1 - t);
    // Fine erosion only where it can be seen: far away it would just sparkle.
    float detail = B.w * sat(1.0 - (t - 25000.0) * detailFar);
    if (detail > 0.01) d = erode(d, q, h, detail);
    d *= B.y;
    float here = t;
    t += fine;
    // Deeper in, less is seen: the steps grow.
    fine *= 1.05;
    if (d <= 0.002) continue;
    float sigma = d * SIGMA;
    float sunUp = dot(u_sunDir, normalize(P));
    float sunVis = smoothstep(-0.07, 0.03, sunUp);
    float od = (kind == 5 || sunVis <= 0.0) ? 0.0 : lightDepth(q, h, cover, sunUp, thick, B, kind, T > 0.35 ? u_lightSteps : 2.0);
    float sunE = dot(phase, exp(-od * vec3(1.0, 0.35, 0.1225)));
    // "Powder": thin edges facing away from the sun look darker than the lit body.
    float powder = mix(1.0, 1.0 - exp(-sigma * 160.0), powderK);
    vec3 amb = u_ambCol * mix(0.62, 1.15, sat(h * 1.4));
    vec3 S = (u_sunCol * sunE * powder * sunVis * 1.4 + amb * 0.85) * sigma;
    float Tr = exp(-sigma * dt);
    col += T * (S - S * Tr) / sigma;
    tw += T * (1.0 - Tr) * here;
    T *= Tr;
    if (T < 0.025) break;
  }
  float alpha = 1.0 - T;
  tMean = alpha > 0.0 ? tw / alpha : t1;
  return vec4(col, alpha);
}

// Fade into the horizon haze with distance, warm toward the sun.
vec3 aerial(vec3 col, float alpha, vec3 dir, float t) {
  vec3 hz = normalize(dir - u_up * dot(dir, u_up) + 1e-6);
  vec3 sunHz = normalize(u_sunDir - u_up * dot(u_sunDir, u_up) + 1e-6);
  vec3 haze = mix(u_hazeAway, u_hazeSun, pow(max(dot(hz, sunHz), 0.0), 3.0));
  float f = clamp((1.0 - exp(-t / 95000.0)) * 0.9, 0.0, 0.9);
  return mix(col, haze * alpha, f);
}

// Cloud shadow on a point of the ground: how much of the sunlight the layers above take away (0..1).
float groundShadow(vec3 P) {
  float rP = length(P);
  float hP = rP - u_surfR;
  float mu = dot(P / rP, u_sunDir);
  if (mu < 0.05) return 0.0;
  float lit = 1.0;
  for (int k = 0; k < 4; k++) {
    vec4 A = k == 0 ? u_l0a : k == 1 ? u_l1a : k == 2 ? u_l2a : u_l3a;
    vec4 B = k == 0 ? u_l0b : k == 1 ? u_l1b : k == 2 ? u_l2b : u_l3b;
    if (A.w < 0.0) continue;
    int kind = int(A.w + 0.5);
    float midH = mix(A.x, A.y, kind == 6 ? 0.3 : 0.45);
    if (hP > midH) continue;
    float R = u_surfR + midH;
    float c = (rP - R) * (rP + R);
    vec2 s = sph(rP * mu, c);
    vec3 Q = P + u_sunDir * s.y;
    float hAbs = midH;
    float dist;
    vec3 q = noiseCoord(Q, hAbs, B, kind, dist);
    vec2 cover = coverAt(q, A.z, kind);
    float d = cover.x > 0.004 ? shape(bent(q), kind == 6 ? 0.3 : 0.4 * cover.y, cover, kind) * B.y * regional(dist) : 0.0;
    lit *= exp(-d * SIGMA * (A.y - A.x) * 0.5);
  }
  return 1.0 - lit;
}

void main() {
  // Only the lower left corner of the target is used, as much of it as the pixel budget allows.
  vec2 uv = v_textureCoordinates / u_res;
  if (uv.x > 1.02 || uv.y > 1.02) {
    out_FragColor = vec4(0.0);
    return;
  }
  vec2 ndc = uv * 2.0 - 1.0;
  vec3 dir = normalize(u_camDir + ndc.x * u_tan.x * u_camRight + ndc.y * u_tan.y * u_camUp);
  float raw = textureLod(depthTexture, uv, 0.0).r;
  // Labels and plane symbols are drawn on the near plane: the blend pass keeps them on top, so look past them here.
  if (raw <= 1e-6) raw = 1.0;
  float sceneT = 1e12;
  if (raw < 1.0) {
  #ifdef LOG_DEPTH
    float dist = exp2(raw * czm_log2FarDepthFromNearPlusOne) - 1.0 + czm_currentFrustum.x;
  #else
    vec4 eye = czm_windowToEyeCoordinates(czm_viewport.xy + uv * czm_viewport.zw, raw);
    float dist = -eye.z / eye.w;
  #endif
    sceneT = dist / max(dot(dir, u_camDir), 1e-3);
  }
  float camR = length(u_camPos);
  float b = camR * dot(dir, normalize(u_camPos));
  // Offset of the first step: nine different ones in every block of 3 x 3 pixels, which the blend pass averages, so
  // smooth parts of a cloud look as if marched with nine times the steps, without grain.
  ivec2 ip = ivec2(gl_FragCoord.xy) % 3;
  float jitter = (float(OFFSETS[ip.y * 3 + ip.x]) + 0.5) / 9.0;

  // Each layer the ray crosses, nearest first.
  vec4 res[4];
  float tm[4];
  float order[4];
  for (int k = 0; k < 4; k++) {
    res[k] = vec4(0.0);
    tm[k] = 1e13;
    order[k] = 1e13;
  }
  // March the layers near to far (they are stored lowest first), and skip those hidden behind solid cloud.
  bool above = u_l0c.y > 0.0;
  float solidT = 1e13;
  for (int j = 0; j < 4; j++) {
    int k = above ? 3 - j : j;
    vec4 A = k == 0 ? u_l0a : k == 1 ? u_l1a : k == 2 ? u_l2a : u_l3a;
    vec4 B = k == 0 ? u_l0b : k == 1 ? u_l1b : k == 2 ? u_l2b : u_l3b;
    vec4 Cc = k == 0 ? u_l0c : k == 1 ? u_l1c : k == 2 ? u_l2c : u_l3c;
    if (A.w < 0.0 || A.z <= 0.0) continue;
    vec2 seg = slab(b, Cc.x, Cc.y);
    if (seg.y < seg.x) continue;
    float t0 = max(seg.x, 0.0);
    float t1 = min(min(seg.y, sceneT), min(MAX_DIST, t0 + MAX_SPAN));
    if (t1 <= t0 || t0 > solidT) continue;
    float tMean;
    vec4 r = marchLayer(dir, t0, t1, A, B, jitter, tMean);
    r.rgb = aerial(r.rgb, r.a, dir, tMean);
    vec3 rel = u_camPos + dir * tMean - u_origin;
    r *= regional(length(vec2(dot(rel, u_east), dot(rel, u_north)) - u_anchorXY));
    res[k] = r;
    tm[k] = tMean;
    order[k] = t0;
    if (r.a > 0.985) solidT = min(solidT, tMean);
  }
  vec3 acc = vec3(0.0);
  float a = 0.0;
  for (int n = 0; n < 4; n++) {
    int best = -1;
    float bt = 1e12;
    for (int k = 0; k < 4; k++) if (order[k] < bt) { bt = order[k]; best = k; }
    if (best < 0) break;
    vec4 r = best == 0 ? res[0] : best == 1 ? res[1] : best == 2 ? res[2] : res[3];
    acc += (1.0 - a) * r.rgb;
    a += (1.0 - a) * r.a;
    if (best == 0) order[0] = 1e13; else if (best == 1) order[1] = 1e13; else if (best == 2) order[2] = 1e13; else order[3] = 1e13;
  }
  // Exposure: like film, highlights ease toward white instead of clipping, so sunlit tops keep their shape.
  if (a > 0.001) acc = a * (1.0 - exp(-acc / a * 1.25));

  // From high up the clouds turn transparent as a whole. (Thinning their cover instead would break them into rows.)
  // On the free map a heavy cover also lets the ground through where the view looks down on it.
  float show = u_fade * (1.0 - 0.75 * u_see * smoothstep(0.06, 0.4, -dot(dir, u_up)));
  acc *= show;
  a *= show;

  // Cloud shadows on the ground and buildings: sunlight taken away, sky light left.
  if (raw < 1.0 && u_fade > 0.001) {
    vec3 P = u_camPos + dir * sceneT;
    float sh = groundShadow(P) * 0.42 * u_fade;
    a += (1.0 - a) * sh;
  }

  // Sunrise and sunset sky behind the clouds: an orange band on the horizon toward the sun, a pink belt away from it,
  // deep blue above, a warm glow around the sun.
  if (raw >= 1.0 && u_skyAlpha > 0.0) {
    float mu = dot(dir, u_up);
    float y = asin(clamp(mu, -1.0, 1.0)) + u_dip;
    if (y > -0.03) {
      vec3 L = u_sunDir;
      vec3 hz = normalize(dir - u_up * dot(dir, u_up) + 1e-6);
      vec3 sunHz = normalize(L - u_up * dot(L, u_up) + 1e-6);
      float sunward = pow(max(dot(hz, sunHz) * 0.5 + 0.5, 0.0), 3.0);
      float band = exp(-max(y, 0.0) / mix(0.05, 0.12, sunward));
      vec3 bandCol = mix(u_hazeAway, u_hazeSun, sunward);
      vec3 sky = mix(u_zenith, bandCol, band);
      float cs = max(dot(dir, L), 0.0);
      sky += u_hazeSun * (pow(cs, 10.0) * 0.35 + pow(cs, 200.0) * 0.6);
      sky += mix(vec3(1.0, 0.95, 0.85), u_hazeSun, 0.4) * smoothstep(0.999955, 0.99998, cs) * 1.5;
      float s = u_skyAlpha * smoothstep(-0.03, 0.0, y);
      acc += (1.0 - a) * s * sky;
      a += (1.0 - a) * s;
    }
  }
  out_FragColor = vec4(acc, a);
}
`;

const COPY = /* glsl */ `
uniform sampler2D colorTexture;
in vec2 v_textureCoordinates;
void main() {
  out_FragColor = texture(colorTexture, v_textureCoordinates);
}
`;

// Upsample the half-resolution clouds, averaging out the march's step offsets, then put them over the scene
// (premultiplied).
const BLEND = /* glsl */ `
uniform sampler2D colorTexture;
uniform sampler2D sceneTexture;
uniform sampler2D depthTexture;
uniform float u_res;
in vec2 v_textureCoordinates;
vec4 tap(float x, float y) { return texture(colorTexture, vec2(x, y)); }
float mark(vec2 o) { return textureLod(depthTexture, v_textureCoordinates + o, 0.0).r <= 1e-6 ? 1.0 : 0.0; }
void main() {
  vec2 px = 1.0 / vec2(textureSize(colorTexture, 0));
  // The average of exactly 3 x 3 cloud pixels around this point (four filtered reads), so every step offset of the march
  // counts the same and none of their pattern is left.
  vec2 p = v_textureCoordinates * u_res / px - 1.5;
  vec2 i = floor(p) + 0.5;
  vec2 g = fract(p);
  vec2 w0 = 2.0 - g;
  vec2 w1 = 1.0 + g;
  vec2 x0 = (i + 1.0 / w0) * px;
  vec2 x1 = (i + 2.0 + g / w1) * px;
  vec4 c = w0.y * (w0.x * tap(x0.x, x0.y) + w1.x * tap(x1.x, x0.y)) + w1.y * (w0.x * tap(x0.x, x1.y) + w1.x * tap(x1.x, x1.y));
  c /= 9.0;
  vec4 scene = texture(sceneTexture, v_textureCoordinates);
  // Labels and plane symbols (drawn on the near plane) stay readable in front of the clouds, with their outlines, which
  // leave no depth of their own.
  vec2 o = 1.5 / vec2(textureSize(depthTexture, 0));
  float label = mark(vec2(0.0)) * 2.0 + mark(vec2(o.x, o.y)) + mark(vec2(-o.x, o.y)) + mark(vec2(o.x, -o.y)) + mark(-o);
  c *= 1.0 - min(1.0, label * 0.5);
  out_FragColor = vec4(c.rgb + (1.0 - c.a) * scene.rgb, scene.a);
}
`;
