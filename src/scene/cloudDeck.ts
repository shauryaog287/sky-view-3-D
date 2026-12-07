import { Cartesian2, Cartesian3, Cartesian4, Matrix3, PostProcessStage, PostProcessStageComposite, Simon1994PlanetaryPositions, Transforms, type Viewer } from 'cesium';
import type { DeckLight, DeckStyle } from '../../shared/clouds';

/** One deck: its height (m above the ellipsoid), share of sky covered and how it is drawn. */
export interface DeckLayer {
  heightM: number;
  coverage: number;
  style: DeckStyle;
  /** Distance (m) inside which separate 3D puffs are drawn instead; 0 for none. */
  nearFadeM: number;
}

const MAX_LAYERS = 3;

/**
 * The cloud sea: every flat cloud layer drawn as a continuous, lumpy deck that runs out to the horizon (450 km), the
 * way it looks from a cockpit or a mountain top. A full-screen pass intersects each view ray with the layer (a shell
 * around the Earth at the layer's height), shapes the clouds with noise fixed to the Earth (so they do not swim as the
 * camera moves; they drift with the wind), and lights them:
 *  - tops catch the sun on the side facing it, valleys between the lumps fall into blue sky-light shadow;
 *  - a bright rim around the sun (forward scattering, the silver lining);
 *  - the distance fades into horizon haze that is warm toward the sun at sunrise and sunset and cool away from it;
 *  - from below, the deck is a grey ceiling, darker where it is thick.
 * Terrain, buildings and aircraft in front of a deck hide it (depth test against the scene).
 */
export class CloudDeck {
  private readonly stage: PostProcessStageComposite;
  private readonly camPos = new Cartesian3();
  private readonly camDir = new Cartesian3();
  private readonly camUp = new Cartesian3();
  private readonly camRight = new Cartesian3();
  private readonly up = new Cartesian3();
  private readonly tan = new Cartesian2();
  private camR = 6_371_000;
  private readonly a = [new Cartesian4(), new Cartesian4(), new Cartesian4()];
  private readonly b = [new Cartesian4(), new Cartesian4(), new Cartesian4()];
  private readonly sunDir = new Cartesian3(0, 0, 1);
  private readonly rot = new Matrix3();
  private readonly sun = new Cartesian3(1, 1, 1);
  private readonly ambient = new Cartesian3(0.5, 0.55, 0.65);
  private readonly hazeSun = new Cartesian3(0.9, 0.9, 0.95);
  private readonly hazeAway = new Cartesian3(0.75, 0.8, 0.9);
  private readonly zenith = new Cartesian3(0.24, 0.48, 0.84);
  private skyAlpha = 0;
  private dip = 0;
  private readonly wind = new Cartesian3();
  private readonly windVel = new Cartesian3();
  private layers: DeckLayer[] = [];
  private lastMs = 0;

  constructor(private readonly viewer: Viewer) {
    const uniforms: Record<string, () => unknown> = {
      u_camPos: () => this.camPos,
      u_camDir: () => this.camDir,
      u_camUp: () => this.camUp,
      u_camRight: () => this.camRight,
      u_up: () => this.up,
      u_tan: () => this.tan,
      u_camR: () => this.camR,
      u_sunDir: () => this.sunDir,
      u_sunCol: () => this.sun,
      u_ambCol: () => this.ambient,
      u_hazeSun: () => this.hazeSun,
      u_hazeAway: () => this.hazeAway,
      u_wind: () => this.wind,
      u_zenith: () => this.zenith,
      u_skyAlpha: () => this.skyAlpha,
      u_dip: () => this.dip,
    };
    for (let i = 0; i < MAX_LAYERS; i++) {
      uniforms[`u_l${i}a`] = () => this.a[i];
      uniforms[`u_l${i}b`] = () => this.b[i];
    }
    // Clouds are soft: render them at half resolution (a quarter of the pixels), then blend over the full-size scene.
    // A copy of the scene goes first, so the blend can read it by name after the cloud pass has replaced the chain's
    // colour (a composite fed the scene to every stage drops the sky on some drivers).
    const copy = new PostProcessStage({ name: 'sv_cloud_deck_scene', fragmentShader: COPY });
    const render = new PostProcessStage({ name: 'sv_cloud_deck_render', fragmentShader: SHADER, uniforms, textureScale: 0.5 });
    const blend = new PostProcessStage({ name: 'sv_cloud_deck_blend', fragmentShader: BLEND, uniforms: { sceneTexture: 'sv_cloud_deck_scene' } });
    this.stage = new PostProcessStageComposite({ name: 'sv_cloud_deck', stages: [copy, render, blend] });
    this.stage.enabled = false;
  }

  /** The stage, for the scene to add to its post-process chain (before the visibility fog). */
  get postProcess() {
    return this.stage;
  }

  setLayers(layers: DeckLayer[]) {
    this.layers = layers.slice(0, MAX_LAYERS);
  }

  setLight(l: DeckLight) {
    Cartesian3.fromArray(l.sun, 0, this.sun);
    Cartesian3.fromArray(l.ambient, 0, this.ambient);
    Cartesian3.fromArray(l.hazeSun, 0, this.hazeSun);
    Cartesian3.fromArray(l.hazeAway, 0, this.hazeAway);
    Cartesian3.fromArray(l.zenith, 0, this.zenith);
    this.skyAlpha = l.skyAlpha;
  }

  /** Drift with the wind: velocity in m/s east and north at a place (Earth-fixed). */
  setWind(eastMs: number, northMs: number, east: Cartesian3, north: Cartesian3) {
    Cartesian3.add(Cartesian3.multiplyByScalar(east, eastMs, new Cartesian3()), Cartesian3.multiplyByScalar(north, northMs, new Cartesian3()), this.windVel);
  }

  /** On when there is a deck to draw or a sunrise / sunset sky to paint. */
  set enabled(on: boolean) {
    this.stage.enabled = on && (this.layers.length > 0 || this.skyAlpha > 0.01);
  }

  /** Per frame: camera, sun and each layer's ray-shell constant. */
  update(nowMs: number) {
    if (!this.stage.enabled) return;
    const { camera, scene } = this.viewer;
    Cartesian3.clone(camera.positionWC, this.camPos);
    Cartesian3.clone(camera.directionWC, this.camDir);
    Cartesian3.clone(camera.upWC, this.camUp);
    Cartesian3.clone(camera.rightWC, this.camRight);
    this.camR = Cartesian3.magnitude(this.camPos);
    Cartesian3.divideByScalar(this.camPos, this.camR, this.up);
    const f = camera.frustum as { fovy?: number; aspectRatio?: number };
    const ty = Math.tan((f.fovy ?? 1) / 2);
    this.tan.x = ty * (f.aspectRatio ?? scene.canvas.clientWidth / Math.max(1, scene.canvas.clientHeight));
    this.tan.y = ty;
    // Sun direction in the Earth-fixed frame (the same one Cesium lights the globe with).
    const time = this.viewer.clock.currentTime;
    const rot = Transforms.computeIcrfToFixedMatrix(time, this.rot) ?? Transforms.computeTemeToPseudoFixedMatrix(time, this.rot);
    Simon1994PlanetaryPositions.computeSunPositionInEarthInertialFrame(time, this.sunDir);
    Matrix3.multiplyByVector(rot, this.sunDir, this.sunDir);
    Cartesian3.normalize(this.sunDir, this.sunDir);
    const dt = this.lastMs ? Math.min(1, (nowMs - this.lastMs) / 1000) : 0;
    this.lastMs = nowMs;
    Cartesian3.add(this.wind, Cartesian3.multiplyByScalar(this.windVel, dt, new Cartesian3()), this.wind);
    // The ground under the camera, as a sphere radius: the layer's shell is this plus the layer's height.
    const surfaceR = this.camR - camera.positionCartographic.height;
    // How far the horizon sits below eye level from this height.
    this.dip = Math.acos(Math.min(1, surfaceR / this.camR));
    for (let i = 0; i < MAX_LAYERS; i++) {
      const l = this.layers[i];
      if (!l) {
        this.b[i].w = 0;
        continue;
      }
      const shellR = surfaceR + l.heightM;
      // camR² − shellR², computed without losing precision: positive above the deck, negative below.
      this.a[i].x = (this.camR - shellR) * (this.camR + shellR);
      this.a[i].y = l.coverage;
      this.a[i].z = l.style.featureM;
      this.a[i].w = l.style.kindId;
      this.b[i].x = l.nearFadeM;
      this.b[i].y = l.style.bump;
      this.b[i].z = l.style.opacity;
      this.b[i].w = 1;
    }
  }

  destroy() {
    this.viewer.scene.postProcessStages.remove(this.stage);
  }
}

const SHADER = /* glsl */ `
uniform sampler2D depthTexture;
in vec2 v_textureCoordinates;
uniform vec3 u_camPos;
uniform vec3 u_camDir;
uniform vec3 u_camUp;
uniform vec3 u_camRight;
uniform vec3 u_up;
uniform vec2 u_tan;
uniform float u_camR;
uniform vec4 u_l0a; uniform vec4 u_l0b;
uniform vec4 u_l1a; uniform vec4 u_l1b;
uniform vec4 u_l2a; uniform vec4 u_l2b;
uniform vec3 u_sunDir;
uniform vec3 u_sunCol;
uniform vec3 u_ambCol;
uniform vec3 u_hazeSun;
uniform vec3 u_hazeAway;
uniform vec3 u_wind;
uniform vec3 u_zenith;
uniform float u_skyAlpha;
uniform float u_dip;

const float MAX_DIST = 450000.0;

float hash(vec3 p) {
  p = fract(p * 0.3183099 + 0.1);
  p *= 17.0;
  return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
}
float noise(vec3 x) {
  vec3 i = floor(x);
  vec3 f = fract(x);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(hash(i), hash(i + vec3(1, 0, 0)), f.x), mix(hash(i + vec3(0, 1, 0)), hash(i + vec3(1, 1, 0)), f.x), f.y),
             mix(mix(hash(i + vec3(0, 0, 1)), hash(i + vec3(1, 0, 1)), f.x), mix(hash(i + vec3(0, 1, 1)), hash(i + vec3(1, 1, 1)), f.x), f.y), f.z);
}
float fbm(vec3 p, int octaves) {
  float a = 0.5, s = 0.0, n = 0.0;
  for (int i = 0; i < 6; i++) {
    if (i >= octaves) break;
    s += a * noise(p);
    n += a;
    p = p * 2.03 + vec3(1.7, 9.2, 3.1);
    a *= 0.5;
  }
  // Spread the narrow value-noise distribution to roughly 0..1.
  return clamp((s / n - 0.5) * 2.3 + 0.5, 0.0, 1.0);
}

// Cloud amount at a point of the deck: large patches (so cover varies across the sky) times lumps.
float cloudField(vec3 q, float coverage, int kind, int octaves) {
  float patches = fbm(q * 0.11 + vec3(5.2, 1.3, 7.7), 3);
  float lumps = fbm(q, octaves);
  float n = mix(lumps, patches, kind == 5 ? 0.15 : 0.35);
  float lo = 1.0 - coverage - 0.06;
  return smoothstep(lo, lo + (kind == 2 || kind == 4 ? 0.35 : 0.22), n);
}

// Height of the cloud tops (0..1): heaps plus finer lumps, the fine ones only near the camera.
float billow(vec3 q, float t) {
  float big = fbm(q, 3);
  float fine = t < 40000.0 ? fbm(q * 3.3 + vec3(3.1, 7.4, 1.9), 3) : 0.5;
  return big * 0.86 + fine * 0.14;
}

// One layer: colour and opacity where the view ray meets it, and the distance to that point (-1: no hit).
vec4 deck(vec3 dir, float mu, vec4 A, vec4 B, out float tHit) {
  tHit = -1.0;
  if (B.w < 0.5) return vec4(0.0);
  float c = A.x;
  float b = u_camR * mu;
  float D = b * b - c;
  if (D < 0.0) return vec4(0.0);
  float sq = sqrt(D);
  bool above = c > 0.0;
  float t;
  if (above) {
    if (b >= 0.0) return vec4(0.0);
    t = c / (sq - b);
  } else {
    t = b > 0.0 ? -c / (b + sq) : sq - b;
  }
  if (t <= 0.0 || t > MAX_DIST) return vec4(0.0);
  int kind = int(A.w + 0.5);
  vec3 P = u_camPos + dir * t;
  vec3 upH = normalize(P);
  vec3 east = normalize(cross(vec3(0.0, 0.0, 1.0), upH));
  vec3 north = cross(upH, east);
  vec3 W = P + u_wind;
  // Cirrus: long streaks (stretched along the Earth's axis, roughly north-south).
  vec3 q = kind == 5 ? W / A.z * vec3(1.0, 1.0, 0.22) : W / A.z;
  // Fewer octaves far away, where the detail would only shimmer.
  int oct = t < 60000.0 ? 5 : (t < 180000.0 ? 4 : 3);
  // Heaps are shaped as if the sky were at most two-thirds covered, so even an overcast deck is made of distinct
  // billows; on a closed deck the gaps between them are filled by the shadowed body of the layer below the tops.
  float closed = smoothstep(0.85, 0.95, A.y);
  float dens = cloudField(q, mix(A.y, 0.62, closed), kind, oct);
  float body = max(dens, closed);
  if (body < 0.004) { tHit = t; return vec4(0.0); }
  // Billows: a height field of big heaps with smaller cauliflower lumps on them. Its slope tilts the surface toward or
  // away from the sun; valleys between heaps sit in sky-light shadow.
  float e = 0.05;
  float n0 = billow(q, t);
  float gx = (billow(q + east * e, t) - n0) / e;
  float gy = (billow(q + north * e, t) - n0) / e;
  float k = B.y * 0.6 * smoothstep(0.0, 0.5, dens);
  vec3 nrm = normalize(upH - (gx * east + gy * north) * k);
  float ao = mix(0.58, 1.0, smoothstep(0.15, 0.85, n0 * (0.4 + 0.6 * dens)));
  vec3 L = u_sunDir;
  float sunUp = dot(L, upH);
  float sunVis = smoothstep(-0.08, 0.02, sunUp);
  vec3 col;
  if (above) {
    // Half-Lambert, squared: slopes facing a low sun glow, flat tops are grazed, the far sides fall into shadow.
    float lit = pow(clamp(dot(nrm, L) * 0.5 + 0.5, 0.0, 1.0), 2.2);
    float sky = 0.6 + 0.4 * dot(nrm, upH);
    // A high sun lights the tops head-on: less gain, or the deck clips to flat white.
    float gain = mix(1.25, 0.95, smoothstep(0.1, 0.6, sunUp));
    col = u_ambCol * ao * sky * mix(1.0, 0.9, smoothstep(0.1, 0.6, sunUp)) + u_sunCol * lit * ao * sunVis * gain;
    // Silver lining: thin edges toward the sun light up.
    float rim = pow(max(dot(dir, L), 0.0), 10.0) * (1.0 - 0.6 * dens);
    col += u_sunCol * rim * 0.8 * sunVis;
  } else {
    // Ceiling: grey underside, darker where thick, a little sun through the thin parts.
    col = (u_ambCol * 0.85 + u_sunCol * 0.18 * sunVis) * mix(1.0, 0.5, dens * (kind == 5 ? 0.2 : 1.0)) * mix(0.8, 1.0, ao);
    col += u_sunCol * pow(max(dot(dir, L), 0.0), 12.0) * (1.0 - body) * 0.8 * sunVis;
  }
  if (kind == 5) col = mix(col, u_ambCol + u_sunCol, 0.35);
  // Aerial perspective: distance fades into the horizon haze, warm toward the sun.
  vec3 hz = normalize(dir - u_up * dot(dir, u_up) + 1e-6);
  vec3 sunHz = normalize(L - u_up * dot(L, u_up) + 1e-6);
  vec3 haze = mix(u_hazeAway, u_hazeSun, pow(max(dot(hz, sunHz), 0.0), 3.0));
  float fade = 1.0 - exp(-t / 110000.0);
  col = mix(col, haze, clamp(fade * 0.9, 0.0, 0.9));
  float alpha = body * B.z;
  // Near puffs drawn as 3D clouds: the deck only fills in beyond them.
  if (B.x > 0.0) alpha *= smoothstep(B.x * 0.75, B.x * 1.15, t);
  alpha *= 1.0 - smoothstep(MAX_DIST * 0.8, MAX_DIST, t);
  tHit = t;
  return vec4(col, alpha);
}

void main() {
  vec2 ndc = v_textureCoordinates * 2.0 - 1.0;
  vec3 dir = normalize(u_camDir + ndc.x * u_tan.x * u_camRight + ndc.y * u_tan.y * u_camUp);
  float raw = texture(depthTexture, v_textureCoordinates).r;
  float sceneT = 1e12;
  if (raw < 1.0) {
  #ifdef LOG_DEPTH
    float dist = exp2(raw * czm_log2FarDepthFromNearPlusOne) - 1.0 + czm_currentFrustum.x;
  #else
    vec4 eye = czm_windowToEyeCoordinates(czm_viewport.xy + v_textureCoordinates * czm_viewport.zw, raw);
    float dist = -eye.z / eye.w;
  #endif
    sceneT = dist / max(dot(dir, u_camDir), 1e-3);
  }
  float mu = dot(dir, u_up);
  float t0, t1, t2;
  vec4 c0 = deck(dir, mu, u_l0a, u_l0b, t0);
  vec4 c1 = deck(dir, mu, u_l1a, u_l1b, t1);
  vec4 c2 = deck(dir, mu, u_l2a, u_l2b, t2);
  // Hidden behind the scene, or no hit: nothing.
  if (t0 < 0.0 || t0 > sceneT) c0.a = 0.0;
  if (t1 < 0.0 || t1 > sceneT) c1.a = 0.0;
  if (t2 < 0.0 || t2 > sceneT) c2.a = 0.0;
  if (t0 < 0.0) t0 = 1e13;
  if (t1 < 0.0) t1 = 1e13;
  if (t2 < 0.0) t2 = 1e13;
  // Front to back.
  vec4 tmp; float tt;
  if (t1 < t0) { tmp = c0; c0 = c1; c1 = tmp; tt = t0; t0 = t1; t1 = tt; }
  if (t2 < t1) { tmp = c1; c1 = c2; c2 = tmp; tt = t1; t1 = t2; t2 = tt; }
  if (t1 < t0) { tmp = c0; c0 = c1; c1 = tmp; tt = t0; t0 = t1; t1 = tt; }
  vec3 acc = vec3(0.0);
  float a = 0.0;
  acc += (1.0 - a) * c0.a * c0.rgb; a += (1.0 - a) * c0.a;
  acc += (1.0 - a) * c1.a * c1.rgb; a += (1.0 - a) * c1.a;
  acc += (1.0 - a) * c2.a * c2.rgb; a += (1.0 - a) * c2.a;
  // Sunrise and sunset sky behind the clouds: an orange band on the horizon toward the sun, a pink belt away from it,
  // deep blue above, a warm glow around the sun. Painted over the plain atmosphere, which lacks those colours.
  if (raw >= 1.0 && u_skyAlpha > 0.0) {
    float y = asin(clamp(mu, -1.0, 1.0)) + u_dip;
    if (y > -0.03) {
      vec3 L = u_sunDir;
      vec3 hz = normalize(dir - u_up * dot(dir, u_up) + 1e-6);
      vec3 sunHz = normalize(L - u_up * dot(L, u_up) + 1e-6);
      float sunward = pow(max(dot(hz, sunHz) * 0.5 + 0.5, 0.0), 3.0);
      // The band is tall toward the sun and thin away from it.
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
  // Premultiplied cloud colour and coverage; the blend pass puts it over the scene.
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

const BLEND = /* glsl */ `
uniform sampler2D colorTexture;
uniform sampler2D sceneTexture;
in vec2 v_textureCoordinates;
void main() {
  vec4 scene = texture(sceneTexture, v_textureCoordinates);
  vec4 cloud = texture(colorTexture, v_textureCoordinates);
  out_FragColor = vec4(cloud.rgb + (1.0 - cloud.a) * scene.rgb, scene.a);
}
`;
