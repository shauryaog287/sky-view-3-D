import { sceneNowMs } from './sceneTime';
import {
  Cartesian2,
  Cartesian3,
  Cartographic,
  CloudCollection,
  Color,
  Math as CesiumMath,
  PostProcessStage,
  Transforms,
  type Viewer,
} from 'cesium';
import type { WeatherInfo } from '../../shared/types';
import { destinationPoint, FT_TO_M, clamp } from '../../shared/geo';
import { hazeLight, skyTone, solarElevationDeg } from '../../shared/sun';
import { CLOUD_SHAPES, COVER_FRACTION, DECK_COVERAGE, DECK_STYLES, cloudLayersFrom, cloudLight, deckLight, horizonDipDeg, type CloudKind } from '../../shared/clouds';
import { CloudDeck, type DeckLayer } from './cloudDeck';
import type { BaseLayers } from './baseLayers';
import { StarField } from './stars';
import { limitingMagnitude } from '../../shared/stars';

/** Deterministic PRNG so a cloud field looks the same every time for the same place. */
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Sky & weather rendering:
 *  - Real-time sun (Cesium lighting follows the clock); photoreal tiles, which have baked daylight, are dimmed and
 *    tinted by solar elevation (golden hour, twilight, night).
 *  - Visibility fog: a depth-based post-process (works on 3D tiles and models, unlike globe fog), density from METAR /
 *    Open-Meteo visibility, strongest when the camera is inside the haze layer.
 *  - Cloud layers: procedural clouds of the right kind at each reported height around the followed aircraft (cumulus,
 *    stratocumulus decks, stratus, altocumulus, altostratus, cirrus, towering cumulonimbus), lit by the sun as seen
 *    from their own height, so high cloud keeps the sunset colours after the ground is dark.
 */
export class SkyController {
  private readonly fog: PostProcessStage;
  private readonly clouds: CloudCollection;
  private readonly stars: StarField;
  private readonly deck: CloudDeck;
  private deckHeightM = 3000;
  private weather: WeatherInfo | null = null;
  private visibilityM = 50_000;
  private density = 0;
  private skyAmount = 0;
  private readonly fogBase = new Color(0.76, 0.79, 0.83, 1);
  private readonly fogColor = new Color(0.76, 0.79, 0.83, 1);
  private lastTone = 0;
  private cloudKey = '';
  private maxClouds = 60;
  private fogAllowed = true;
  private effects = true;
  /** Daylight left in the haze (1 by day, ~0.05 on a moonless night), from the sun's elevation at the camera. */
  private hazeLight = 1;
  /** Height (m) and shade of each cloud, in collection order, for relighting. */
  private cloudMeta: { heightM: number; shade: number }[] = [];
  /** Ground height (m, ellipsoid) under the focus point; set by the scene. */
  groundM = 0;

  constructor(
    private readonly viewer: Viewer,
    private readonly base: BaseLayers,
  ) {
    this.fog = new PostProcessStage({
      name: 'sv_visibility_fog',
      fragmentShader: `
        uniform sampler2D colorTexture;
        uniform sampler2D depthTexture;
        uniform float u_density;
        uniform float u_skyAmount;
        uniform vec3 u_fogColor;
        in vec2 v_textureCoordinates;
        void main() {
          vec4 color = texture(colorTexture, v_textureCoordinates);
          float raw = texture(depthTexture, v_textureCoordinates).r;
          if (raw >= 1.0) {
            out_FragColor = vec4(mix(color.rgb, u_fogColor, u_skyAmount), color.a);
            return;
          }
        #ifdef LOG_DEPTH
          // Logarithmic depth: undo the log encoding to get the distance along the view axis.
          float dist = exp2(raw * czm_log2FarDepthFromNearPlusOne) - 1.0 + czm_currentFrustum.x;
        #else
          vec4 eye = czm_windowToEyeCoordinates(gl_FragCoord.xy, raw);
          float dist = -eye.z / eye.w;
        #endif
          float f = 1.0 - exp(-dist * u_density);
          out_FragColor = vec4(mix(color.rgb, u_fogColor, clamp(f, 0.0, 0.96)), color.a);
        }
      `,
      uniforms: {
        u_density: () => this.density,
        u_skyAmount: () => this.skyAmount,
        u_fogColor: () => this.fogColor,
      },
    });
    this.fog.enabled = false;
    // The cloud sea goes first: the visibility fog then hazes it like everything else.
    this.deck = new CloudDeck(viewer);
    viewer.scene.postProcessStages.add(this.deck.postProcess);
    viewer.scene.postProcessStages.add(this.fog);
    this.clouds = viewer.scene.primitives.add(new CloudCollection({ noiseDetail: 16 }));
    this.stars = new StarField(viewer);
    // The sun's disc and glare, and the moon lit by the sun (phase and earthshine-free, as Cesium draws it).
    if (viewer.scene.sun) viewer.scene.sun.glowFactor = 1.4;
    if (viewer.scene.moon) viewer.scene.moon.show = true;
  }

  configure(opts: { maxClouds: number; fog: boolean; effects: boolean }) {
    this.maxClouds = opts.maxClouds;
    this.fogAllowed = opts.fog;
    this.effects = opts.effects;
    this.cloudKey = '';
    if (!opts.effects || opts.maxClouds === 0) {
      this.clouds.removeAll();
      this.cloudMeta = [];
      this.deck.setLayers([]);
    }
  }

  setWeather(w: WeatherInfo | null) {
    this.weather = w;
    this.visibilityM = w?.visibilityM ?? 50_000;
    const wx = w?.metar?.wx ?? '';
    // Haze / smoke / dust look brownish; mist and fog look grey-blue.
    if (/HZ|FU|DU|SA/.test(wx)) Color.fromBytes(198, 186, 165, 255, this.fogBase);
    else Color.fromBytes(196, 204, 214, 255, this.fogBase);
    this.tintFog();
    this.cloudKey = '';
  }

  /** Per-frame: cheap uniform updates; tone recomputed once per second. */
  update(now: number, focus?: { lat: number; lon: number }) {
    const cam = this.viewer.camera.positionCartographic;
    if (now - this.lastTone > 1000) {
      this.lastTone = now;
      const elev = solarElevationDeg(CesiumMath.toDegrees(cam.latitude), CesiumMath.toDegrees(cam.longitude), sceneNowMs());
      const tone = skyTone(elev);
      this.hazeLight = hazeLight(elev);
      this.base.setTileTone(tone.brightness, tone.tint);
      this.tintFog();
      this.lightClouds(elev);
      this.deck.setLight(deckLight(elev + horizonDipDeg(Math.max(this.deckHeightM, cam.height))));
      this.stars.setLimit(limitingMagnitude(elev, cam.height, this.visibilityM));
    }
    // Fog: only meaningful when visibility is reduced and the camera is low (inside the haze layer).
    const camAgl = Math.max(0, cam.height - this.groundM);
    const inLayer = clamp(1 - (camAgl - 1200) / 3500, 0.06, 1);
    const reduced = this.visibilityM < 15_000;
    const on = this.effects && this.fogAllowed && reduced;
    this.fog.enabled = on;
    if (on) {
      this.density = (3 / Math.max(150, this.visibilityM)) * inLayer;
      this.skyAmount = clamp((1 - this.visibilityM / 8000) * inLayer, 0, 0.75);
    }
    const cloudsOn = this.effects && this.maxClouds > 0;
    if (focus && cloudsOn) this.updateClouds(focus);
    // The sunrise / sunset sky is not weather: everyone gets it, except on the battery-saving quality.
    this.deck.enabled = this.maxClouds > 0;
    this.deck.update(now);
  }

  /**
   * Fog gets darker at night: it only scatters whatever light there is, so after dark distant ground fades into a
   * near-black, faintly blue murk (the map's own night floor is kept brighter so maps stay readable).
   */
  private tintFog() {
    const k = this.hazeLight;
    this.fogColor.red = this.fogBase.red * k;
    this.fogColor.green = this.fogBase.green * k;
    this.fogColor.blue = this.fogBase.blue * k * 0.9 + 0.035 * (1 - k);
  }

  /** Light every cloud by the sun as seen from its own height (high cloud catches the sun after sunset). */
  private lightClouds(elevDeg: number) {
    for (let i = 0; i < this.clouds.length && i < this.cloudMeta.length; i++) {
      const m = this.cloudMeta[i];
      const l = cloudLight(elevDeg + horizonDipDeg(m.heightM));
      const c = this.clouds.get(i);
      c.color = new Color(l.rgb[0] * m.shade, l.rgb[1] * m.shade, l.rgb[2] * m.shade, 1);
      c.brightness = clamp(l.brightness, 0.1, 1);
    }
  }

  private updateClouds(focus: { lat: number; lon: number }) {
    const layers = cloudLayersFrom(this.weather);
    // Rebuild only when the focus moves to another ~8 km cell or the weather changes.
    const cell = `${Math.round(focus.lat * 14)}:${Math.round(focus.lon * 14)}`;
    const key = `${cell}|${layers.map((l) => `${l.cover}${l.baseFt}${l.kind}`).join(',')}|${this.maxClouds}`;
    if (key === this.cloudKey) return;
    this.cloudKey = key;
    this.clouds.removeAll();
    this.cloudMeta = [];
    this.setDeck(focus, layers);
    if (!layers.length) return;
    const rand = mulberry32(Math.abs(Math.round(focus.lat * 100) * 7919 + Math.round(focus.lon * 100)));
    const share = 1 / Math.max(1, layers.length * 0.75);
    for (const layer of layers) {
      // Flat layers are drawn by the cloud deck; only heaps and towers are separate 3D clouds.
      if (layer.kind !== 'towering' && !DECK_STYLES[layer.kind].nearPuffs) continue;
      const shape = CLOUD_SHAPES[layer.kind];
      const n = Math.max(1, Math.round(this.maxClouds * (COVER_FRACTION[layer.cover] ?? 0) * shape.density * share));
      const baseM = this.groundM + layer.baseFt * FT_TO_M;
      const between = (r: [number, number]) => r[0] + rand() * (r[1] - r[0]);
      // Decks are a little ragged in height; heaps all share the condensation level (flat bases).
      const jitter = layer.kind === 'cumulus' || layer.kind === 'towering' ? 30 : layer.kind === 'cirrus' ? 600 : 150;
      // Grow the puffs so together they cover the reported share of the sky (a BKN deck looks broken, not dotted);
      // the cloud budget caps the count, not the cover.
      const meanW = (shape.width[0] + shape.width[1]) / 2;
      const wanted = (COVER_FRACTION[layer.cover] ?? 0) * Math.PI * shape.radiusM ** 2 * 0.8;
      const grow = shape.stack > 1 ? 1 : clamp(Math.sqrt(wanted / (n * meanW * meanW * 0.6)), 1, 3.5);
      for (let i = 0; i < n; i++) {
        const r = shape.radiusM * Math.sqrt(rand());
        const p = destinationPoint(focus.lat, focus.lon, rand() * 360, r);
        const w = between(shape.width) * grow;
        const h = w * between(shape.aspect);
        const base = baseM + (rand() - 0.5) * jitter;
        if (shape.stack === 1) {
          this.add(p, base + h * 0.45, w, h, between(shape.slice), this.shadeOf(layer.kind, 0, 1), base);
          continue;
        }
        // A tower: overlapping clusters of heaps climbing to the tropopause, narrowing, then a wide flat anvil.
        for (let k = 0; k < shape.stack; k++) {
          const top = k === shape.stack - 1;
          const kw = top ? w * 3.2 : w * (1 - 0.035 * k);
          const kh = top ? h * 0.3 : h;
          const y = base + kh * 0.45 + k * h * 0.27;
          for (let j = 0; j < (top ? 5 : 3); j++) {
            const q = j === 0 ? p : destinationPoint(p.lat, p.lon, rand() * 360, kw * (top ? 0.3 : 0.12 + rand() * 0.15));
            this.add(q, y + (rand() - 0.5) * h * 0.15, kw * (0.75 + rand() * 0.3), kh, between(shape.slice), this.shadeOf(layer.kind, k, shape.stack), y);
          }
        }
      }
    }
    const cam = this.viewer.camera.positionCartographic;
    this.lightClouds(solarElevationDeg(CesiumMath.toDegrees(cam.latitude), CesiumMath.toDegrees(cam.longitude), sceneNowMs()));
  }

  /** Hand every flat layer to the cloud deck, which draws it out to the horizon. */
  private setDeck(focus: { lat: number; lon: number }, layers: ReturnType<typeof cloudLayersFrom>) {
    const decks: DeckLayer[] = [];
    for (const l of layers) {
      if (l.kind === 'towering') continue;
      const style = DECK_STYLES[l.kind];
      decks.push({
        heightM: this.groundM + l.baseFt * FT_TO_M + style.thicknessM * 0.5,
        coverage: DECK_COVERAGE[l.cover] ?? 0.3,
        style,
        nearFadeM: style.nearPuffs ? CLOUD_SHAPES[l.kind].radiusM : 0,
      });
    }
    this.deck.setLayers(decks);
    if (decks.length) this.deckHeightM = decks.reduce((s, d) => s + d.heightM, 0) / decks.length;
    // Clouds drift with the wind aloft: the surface wind, stronger and veered a little with height.
    const kt = Math.max(8, (this.weather?.windKt ?? 6) * 2.2);
    const towards = CesiumMath.toRadians((this.weather?.windDir ?? 270) + 180 + 20);
    const p = Cartesian3.fromDegrees(focus.lon, focus.lat);
    const enu = Transforms.eastNorthUpToFixedFrame(p);
    const east = Cartesian3.fromElements(enu[0], enu[1], enu[2]);
    const north = Cartesian3.fromElements(enu[4], enu[5], enu[6]);
    const ms = kt * 0.514444;
    this.deck.setWind(ms * Math.sin(towards), ms * Math.cos(towards), east, north);
  }

  /** Grey of each kind: thick and low cloud is darker, thin ice cloud is bright. */
  private shadeOf(kind: CloudKind, level: number, levels: number) {
    if (kind === 'towering') return 0.7 + (0.3 * level) / Math.max(1, levels - 1);
    return { cumulus: 1, stratocumulus: 0.86, stratus: 0.74, altocumulus: 0.96, altostratus: 0.84, cirrus: 1 }[kind];
  }

  private add(p: { lat: number; lon: number }, heightM: number, w: number, h: number, slice: number, shade: number, metaHeight: number) {
    this.clouds.add({
      position: Cartesian3.fromDegrees(p.lon, p.lat, heightM),
      scale: new Cartesian2(w, h),
      maximumSize: new Cartesian3(w * 0.5, h * 0.5, w * 0.35),
      slice,
      brightness: 1,
    });
    this.cloudMeta.push({ heightM: metaHeight, shade });
  }

  destroy() {
    this.viewer.scene.postProcessStages.remove(this.fog);
    this.deck.destroy();
    this.viewer.scene.primitives.remove(this.clouds);
    this.stars.destroy();
  }
}

export function cartoDeg(c: Cartographic) {
  return { lat: CesiumMath.toDegrees(c.latitude), lon: CesiumMath.toDegrees(c.longitude) };
}
