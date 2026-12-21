import { sceneNowMs } from './sceneTime';
import {
  Cartographic,
  Color,
  Math as CesiumMath,
  PostProcessStage,
  type Viewer,
} from 'cesium';
import type { WeatherInfo } from '../../shared/types';
import { hazeLight, skyTone, solarElevationDeg } from '../../shared/sun';
import { hazeFor } from '../../shared/haze';
import { cloudLayersFrom, deckLight, horizonDipDeg, volumeLayersFrom } from '../../shared/clouds';
import { VolumetricClouds, type CloudQuality } from './volumetricClouds';
import type { BaseLayers } from './baseLayers';
import { StarField } from './stars';
import { limitingMagnitude } from '../../shared/stars';

/**
 * Sky & weather rendering:
 *  - Real-time sun (Cesium lighting follows the clock); photoreal tiles, which have baked daylight, are dimmed and
 *    tinted by solar elevation (golden hour, twilight, night).
 *  - Visibility fog: a depth-based post-process (works on 3D tiles and models, unlike globe fog), density from METAR /
 *    Open-Meteo visibility, strongest when the camera is inside the haze layer, gone when it climbs into space.
 *  - Clouds: 3D volumetric clouds of the right kind at each reported height around the weather point (cumulus,
 *    stratocumulus, stratus, altocumulus, altostratus, cirrus, towering cumulonimbus), lit by the sun as seen from
 *    their height, so high cloud keeps the sunset colours after the ground is dark (see VolumetricClouds).
 */
export class SkyController {
  private readonly fog: PostProcessStage;
  private readonly clouds: VolumetricClouds;
  private readonly stars: StarField;
  private deckHeightM = 3000;
  private weather: WeatherInfo | null = null;
  private visibilityM = 50_000;
  private density = 0;
  private skyAmount = 0;
  private maxFog = 0.96;
  /** Eases between the view from or of a followed plane (0) and the free map (1). */
  private map = 1;
  private lastUpdate = 0;
  private readonly fogBase = new Color(0.76, 0.79, 0.83, 1);
  private readonly fogColor = new Color(0.76, 0.79, 0.83, 1);
  private lastTone = 0;
  private cloudKey = '';
  private cloudQuality: CloudQuality = { steps: 40, lightSteps: 4, pixels: 230_000 };
  private fogAllowed = true;
  private effects = true;
  /** Daylight left in the haze (1 by day, ~0.05 on a moonless night), from the sun's elevation at the camera. */
  private hazeLight = 1;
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
        uniform float u_max;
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
          out_FragColor = vec4(mix(color.rgb, u_fogColor, clamp(f, 0.0, u_max)), color.a);
        }
      `,
      uniforms: {
        u_density: () => this.density,
        u_skyAmount: () => this.skyAmount,
        u_max: () => this.maxFog,
        u_fogColor: () => this.fogColor,
      },
    });
    this.fog.enabled = false;
    // Clouds go first: the visibility fog then hazes them like everything else.
    this.clouds = new VolumetricClouds(viewer);
    viewer.scene.postProcessStages.add(this.clouds.postProcess);
    viewer.scene.postProcessStages.add(this.fog);
    this.stars = new StarField(viewer);
    // The sun's disc and glare, and the moon lit by the sun (phase and earthshine-free, as Cesium draws it).
    if (viewer.scene.sun) viewer.scene.sun.glowFactor = 1.4;
    if (viewer.scene.moon) viewer.scene.moon.show = true;
  }

  /** On the free map (no plane being followed) an overcast and haze let the ground show through. */
  set mapView(on: boolean) {
    this.clouds.mapView = on;
  }

  /** cloudSteps 0 turns the clouds (and the twilight sky) off: the battery-saving quality. */
  configure(opts: { cloudSteps: number; cloudLightSteps: number; cloudPixels: number; fog: boolean; effects: boolean }) {
    this.cloudQuality = { steps: opts.cloudSteps, lightSteps: opts.cloudLightSteps, pixels: opts.cloudPixels };
    this.fogAllowed = opts.fog;
    this.effects = opts.effects;
    this.cloudKey = '';
    this.clouds.configure(opts.cloudSteps > 0, this.cloudQuality);
    if (!opts.effects || opts.cloudSteps === 0) this.clouds.setLayers([]);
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
      this.clouds.setLight(deckLight(elev + horizonDipDeg(Math.max(this.deckHeightM, cam.height))));
      this.stars.setLimit(limitingMagnitude(elev, cam.height, this.visibilityM));
    }
    const dt = Math.min(0.25, Math.max(0, (now - this.lastUpdate) / 1000));
    this.lastUpdate = now;
    this.map += Math.min(dt, Math.max(-dt, (this.clouds.mapView ? 1 : 0) - this.map));
    const haze = hazeFor(this.visibilityM, Math.max(0, cam.height - this.groundM), this.map);
    this.fog.enabled = this.effects && this.fogAllowed && haze.density > 0;
    this.density = haze.density;
    this.maxFog = haze.max;
    this.skyAmount = haze.sky;
    const cloudsOn = this.effects && this.cloudQuality.steps > 0;
    if (focus && cloudsOn) this.updateClouds(focus);
    else if (!cloudsOn && this.cloudKey !== 'off') {
      this.cloudKey = 'off';
      this.clouds.setLayers([]);
    }
    // The sunrise / sunset sky is not weather: everyone gets it, except on the battery-saving quality.
    this.clouds.update(now);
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

  /**
   * Hand the reported layers to the cloud renderer around the weather point. Rebuilt only when the weather changes or
   * the focus moves on to another ~8 km cell (the clouds themselves are fixed to the ground and do not jump).
   */
  private updateClouds(focus: { lat: number; lon: number }) {
    const layers = cloudLayersFrom(this.weather);
    const cell = `${Math.round(focus.lat * 14)}:${Math.round(focus.lon * 14)}`;
    const key = `${cell}|${layers.map((l) => `${l.cover}${l.baseFt}${l.kind}`).join(',')}|${Math.round(this.groundM / 50)}`;
    if (key === this.cloudKey) return;
    this.cloudKey = key;
    // The clouds sit where the weather was reported, not wherever the focus happens to be when it arrives.
    const at = this.weather ? { lat: this.weather.lat, lon: this.weather.lon } : focus;
    const volumes = volumeLayersFrom(layers);
    this.clouds.setLayers(volumes, { ...at, groundM: this.groundM });
    if (volumes.length) this.deckHeightM = this.groundM + volumes.reduce((s, v) => s + (v.baseM + v.topM) / 2, 0) / volumes.length;
    // Clouds drift with the wind aloft: the surface wind, stronger and veered a little with height.
    const kt = Math.max(8, (this.weather?.windKt ?? 6) * 2.2);
    const towards = CesiumMath.toRadians((this.weather?.windDir ?? 270) + 180 + 20);
    const ms = kt * 0.514444;
    this.clouds.setWind(ms * Math.sin(towards), ms * Math.cos(towards));
  }

  destroy() {
    this.viewer.scene.postProcessStages.remove(this.fog);
    this.clouds.destroy();
    this.stars.destroy();
  }
}

export function cartoDeg(c: Cartographic) {
  return { lat: CesiumMath.toDegrees(c.latitude), lon: CesiumMath.toDegrees(c.longitude) };
}
