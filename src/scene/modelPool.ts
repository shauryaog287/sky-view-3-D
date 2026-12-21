import { Cartesian2, Cartesian3, Cartesian4, Color, CustomShader, Model, ShadowMode, UniformType, type Scene } from 'cesium';
import { airlineFromCallsign } from '../../shared/airlines';
import { paintSchemeFor } from '../../shared/liveries';
import { AircraftLights, type LitAircraft } from './aircraftLights';
import { modelEntry, modelUrl, type ModelGlass } from '../../shared/aircraftModels';
import type { FrameAircraft } from './aircraftLayer';
import { backgroundPrograms, type BackgroundPrograms } from './backgroundPrograms';
import { SkyLight } from './skyLight';
import { aircraftModelMatrix } from './orientation';

interface Slot {
  model: Model;
  id: string;
  ready: boolean;
  /** Per-model livery shader (models with paint zones). */
  shader?: CustomShader;
  livery?: string;
  gearShown?: boolean;
  /** Last cabin-light setting sent to the shader (avoids re-sending an unchanged uniform every frame). */
  lit?: number;
  glassU?: Cartesian4;
}

const SELECT_COLOR = Color.fromCssColorString('#39d0ff');
const OFF = new Cartesian4(1, 1, 1, 0);

/**
 * Airline paint (shared/liveries.ts). Models mark paint zones in the `_LIVERY` vertex attribute (1 = fin and
 * winglets, 0.5 = nacelles, 0.25 = fuselage). On the fuselage the shader needs the position along (tail → nose) and
 * the height on the body (+1 crown, 0 widest point, −1 keel) to place belly, cheatline and rear sweep while windows
 * and door seams stay visible. Generated models encode that in their texture coordinates; imported models
 * (`paintAttr`) carry it in a `_PAINT` attribute written by the import tool, because their texture coordinates
 * belong to the author's own textures. Colours only, no logos.
 * One shader instance per pooled model; Cesium shares the compiled program.
 */
function liveryShader(paintAttr: boolean, glassInfo: ModelGlass | undefined): CustomShader {
  const v4 = () => ({ type: UniformType.VEC4, value: Cartesian4.clone(OFF) });
  // along: 0 tail … 1 nose. h: fuselage height −1 … +1. band: 0 … 1 up the fin (1 on generated winglets).
  const coords = paintAttr
    ? 'vec2 p = fsInput.attributes.paint; float along = p.x; float h = p.y; float band = p.y;'
    : 'vec2 p = fsInput.attributes.texCoord_0; float along = p.x; float h = sin(p.y * 6.2831853); float band = p.y;';
  // Level height for the belly and cheatline: generated models carry it in `_HGT` (9 where they have no fuselage axis).
  const level = paintAttr ? 'float hl = h;' : 'float hl = fsInput.attributes.hgt > 8.0 ? h : fsInput.attributes.hgt;';
  // Glass. Generated models paint it blue-tinted (seals and posts are neutral dark grey, so the tint tells them apart);
  // imported models have plain black or very dark windows.
  const glassMask = paintAttr
    ? '1.0 - smoothstep(0.03, 0.09, lum)'
    : '(1.0 - smoothstep(0.05, 0.12, lum)) * smoothstep(0.45, 0.7, (d0.b - d0.r) / max(d0.b, 0.002))';
  const none: [number, number, number, number] = [2, 2, 2, 2];
  const g = glassInfo ?? { cabin: [], pitch: 0.01, cockpit: 2 };
  const row = (i: number) => {
    const r = g.cabin[i] ?? none;
    return { type: UniformType.VEC4, value: new Cartesian4(r[0], r[1], r[2], r[3]) };
  };
  return new CustomShader({
    uniforms: {
      u_tail: v4(),
      u_tail2: v4(),
      u_body: v4(),
      u_belly: v4(),
      u_cheat: v4(),
      u_sweep: v4(),
      u_engine: v4(),
      u_rowA: row(0),
      u_rowB: row(1),
      // x: window pitch (along), y: where the windscreen starts (along), z: cabin lights 0 … 1, w: cockpit lights 0 … 1.
      u_glass: { type: UniformType.VEC4, value: new Cartesian4(Math.max(g.pitch, 0.002), g.cockpit, 0, 0) },
    },
    fragmentShaderText: `
      void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) {
        float zone = fsInput.attributes.livery;
        ${coords}
        ${level}
        vec3 d0 = material.diffuse;
        vec3 d = d0;
        // Painted skin is bright; windows, windscreen, seams and intakes are dark and keep their colour.
        float lum = clamp(dot(d, vec3(0.3333)) / 0.88, 0.0, 1.0);
        float skin = smoothstep(0.3, 0.62, lum);
        if (zone > 0.75) {
          vec3 c = mix(u_tail.rgb, u_tail2.rgb, u_tail2.a * step(0.62, band));
          d = mix(d, c, u_tail.a${paintAttr ? ' * skin' : ''});
        } else if (zone > 0.38) {
          d = mix(d, u_engine.rgb, u_engine.a${paintAttr ? ' * skin' : ''});
        } else if (zone > 0.15) {
          d = mix(d, d * u_body.rgb, u_body.a);
          d = mix(d, u_belly.rgb * lum, u_belly.a * skin * (1.0 - smoothstep(-0.5, -0.42, hl)));
          d = mix(d, u_cheat.rgb, u_cheat.a * skin * step(-0.2, hl) * step(hl, -0.1) * step(0.13, along) * step(along, 0.9));
          float edge = u_sweep.a * (0.55 + 0.45 * h);
          d = mix(d, u_sweep.rgb * lum, skin * step(along, edge) * step(0.001, u_sweep.a));
          // Windows and windscreen: tinted, glossy glass that mirrors the sky, lit from inside at night.
          float glass = (${glassMask}) * step(0.03, along);
          if (glass > 0.0) {
            vec3 nEC = normalize(material.normalEC);
            vec3 vEC = normalize(-fsInput.attributes.positionEC);
            vec3 upEC = normalize(czm_viewRotation * normalize(fsInput.attributes.positionWC));
            vec3 r = reflect(-vEC, nEC);
            float sky = clamp(dot(r, upEC), -1.0, 1.0);
            float fres = 0.12 + 0.88 * pow(1.0 - clamp(dot(nEC, vEC), 0.0, 1.0), 4.0);
            // Sky colour in the glass: pale cyan near the horizon, deeper blue higher up, dark ground below.
            vec3 skyCol = mix(vec3(0.33, 0.58, 0.78), vec3(0.06, 0.2, 0.46), smoothstep(0.05, 0.7, sky));
            skyCol = mix(vec3(0.03, 0.05, 0.06), skyCol, smoothstep(-0.25, 0.05, sky));
            float day = 1.0 - max(u_glass.z, u_glass.w) * 0.96;
            // Flight-deck glass is a big, smooth, mirror-like pane; cabin windows are small acrylic panes set in the
            // skin that read almost black from outside, with only a soft sky sheen at grazing angles.
            float deck = step(u_glass.y, along);
            d = mix(d, mix(vec3(0.006, 0.012, 0.02), vec3(0.008, 0.03, 0.06), deck), glass);
            material.emissive += glass * skyCol * fres * day * mix(0.42, 0.9, deck);
            material.roughness = mix(material.roughness, 0.05, glass);
            material.specular = mix(material.specular, vec3(0.05), glass);
            // Night: the cabin is lit (some blinds down), the flight deck only dimly.
            float inA = step(u_rowA.x, along) * step(along, u_rowA.y) * step(u_rowA.z, h) * step(h, u_rowA.w);
            float inB = step(u_rowB.x, along) * step(along, u_rowB.y) * step(u_rowB.z, h) * step(h, u_rowB.w);
            float idx = floor(along / u_glass.x + 0.5);
            float side = step(0.0, fsInput.attributes.positionMC.x);
            float rnd = fract(sin(dot(vec2(idx, side), vec2(12.9898, 78.233))) * 43758.5453);
            float lit = rnd < 0.16 ? 0.08 : 0.7 + 0.3 * rnd;
            float cock = step(u_glass.y, along) * step(-0.3, h);
            material.emissive += glass * (max(inA, inB) * lit * u_glass.z * vec3(1.0, 0.74, 0.44) + cock * u_glass.w * vec3(0.16, 0.2, 0.26));
          }
        }
        material.diffuse = d;
      }`,
  });
}

/** CSS sRGB colour → linear RGB (Cesium lights model materials in linear space) with a strength in w. */
function paint4(css: string | undefined, w = 1): Cartesian4 {
  if (!css) return OFF;
  const c = Color.fromCssColorString(css);
  return new Cartesian4(c.red ** 2.2, c.green ** 2.2, c.blue ** 2.2, w);
}

/**
 * Level of detail: the nearest `maxModels` aircraft (within `maxDistance`) are drawn as glTF models; the rest stay
 * billboards. Each aircraft gets the model of its ICAO type (A320neo, 777-300ER, ATR 72 …, see shared/aircraftModels).
 * Models are recycled per type (hidden and reused) instead of being destroyed, so panning around does not churn GPU
 * resources; the glTF itself is fetched once per type and shared by Cesium's resource cache.
 */
export class ModelPool {
  maxModels = 16;
  maxDistance = 35_000;
  /** Followed/selected aircraft keep their model up to this distance. */
  focusDistance = 400_000;
  shadows = false;
  /** Selection outline. Turned off for zoomed ground cameras (narrow FOV makes Cesium's silhouette pass ring). */
  silhouettes = true;
  /** Aircraft whose model must not be drawn (e.g. the one we are sitting in for the cockpit view). */
  readonly hidden = new Set<string>();
  /** Whether the landing gear is down (set by the scene from the flight phase). Defaults to "on the ground". */
  gearDown: (f: FrameAircraft) => boolean = (f) => f.pose.altFt === null;
  private readonly active = new Map<string, Slot>();
  private readonly spare = new Map<string, Slot[]>();
  private creating = 0;
  private readonly pending = new Map<string, number>();

  /** 0 by day … 1 at night (set by the scene): navigation lights only show in the dark. */
  night = 0;
  private readonly lights: AircraftLights;
  private readonly programs: BackgroundPrograms;
  private readonly sky: SkyLight;

  constructor(private readonly scene: Scene) {
    this.lights = new AircraftLights(scene);
    this.programs = backgroundPrograms(scene);
    this.sky = new SkyLight(scene);
  }

  private lastPick = 0;
  private picked = new Set<string>();

  update(list: readonly FrameAircraft[], selected: string | null, followed: string | null): Set<string> {
    // Re-choose which aircraft deserve a model 4×/s (sorting every frame is wasted work); matrices update every frame.
    const t = performance.now();
    if (t - this.lastPick > 250 || (selected && !this.picked.has(selected)) || (followed && !this.picked.has(followed))) {
      this.lastPick = t;
      const next = new Set<string>();
      for (const f of list) if ((f.a.hex === selected || f.a.hex === followed) && f.dist < this.focusDistance) next.add(f.a.hex);
      const near = list.filter((f) => f.dist < this.maxDistance && !next.has(f.a.hex)).sort((a, b) => a.dist - b.dist);
      for (const f of near) {
        if (next.size >= this.maxModels) break;
        next.add(f.a.hex);
      }
      this.picked = next;
    }
    // In the order they were picked: the selected and followed ones first, then the nearest.
    const byHex = new Map<string, FrameAircraft>();
    for (const f of list) if (this.picked.has(f.a.hex)) byHex.set(f.a.hex, f);
    const want = new Map<string, FrameAircraft>();
    for (const hex of this.picked) {
      const f = byHex.get(hex);
      if (f) want.set(hex, f);
    }
    // Release models no longer wanted (or whose type changed, e.g. the type arrived with a later report).
    for (const [hex, slot] of this.active) {
      const f = want.get(hex);
      if (!f || f.a.modelId !== slot.id) this.park(hex, slot);
    }
    this.sky.wanted = want.size > 0;
    const shown = new Set<string>();
    const lit: LitAircraft[] = [];
    for (const [hex, f] of want) {
      let slot = this.active.get(hex);
      if (!slot) {
        slot = this.acquire(f.a.modelId);
        if (!slot) continue;
        this.active.set(hex, slot);
      }
      this.paint(slot, f);
      const sel = hex === selected || hex === followed;
      slot.model.silhouetteSize = sel && this.silhouettes ? 2 : 0;
      slot.model.silhouetteColor = SELECT_COLOR;
      slot.model.shadows = this.shadows ? ShadowMode.ENABLED : ShadowMode.DISABLED;
      aircraftModelMatrix(f.position, f.pose.heading, f.pose.pitch, f.pose.roll, slot.model.modelMatrix);
      if (slot.ready) this.setGear(slot, this.gearDown(f));
      this.lightCabin(slot, f);
      const drawn = slot.model.show && !this.programs.waiting(slot.model);
      slot.model.show = slot.ready && !this.hidden.has(hex);
      // The symbol stays until the model is really on screen (its graphics programs may still be compiling).
      if (slot.model.show ? drawn : slot.ready) shown.add(hex);
      if (slot.model.show && drawn) lit.push({ matrix: slot.model.modelMatrix, entry: modelEntry(slot.id), landing: this.gearDown(f) || (f.pose.altFt !== null && f.pose.altFt < 10_000), seed: parseInt(hex.slice(-3), 16) / 4096 || 0 });
    }
    this.lights.update(lit, t / 1000, this.night, this.scene.camera.positionWC);
    return shown;
  }

  /** Airline paint scheme. Models without paint zones (airline replicas) keep their own colours. */
  private paint(slot: Slot, f: FrameAircraft) {
    if (!slot.shader) return;
    const icao = airlineFromCallsign(f.a.state.callsign)?.icao;
    if (slot.livery === (icao ?? '')) return;
    slot.livery = icao ?? '';
    const s = paintSchemeFor(icao);
    const sh = slot.shader;
    sh.setUniform('u_tail', paint4(s?.tail));
    sh.setUniform('u_tail2', paint4(s?.tail2));
    sh.setUniform('u_body', paint4(s?.body));
    sh.setUniform('u_belly', paint4(s?.belly));
    sh.setUniform('u_cheat', paint4(s?.cheat));
    sh.setUniform('u_sweep', paint4(s?.sweep?.[0], s?.sweep?.[1] ?? 0));
    sh.setUniform('u_engine', paint4(s?.engine));
  }

  /**
   * Cabin and flight-deck lights after dark. Cabin lights are dimmed for takeoff and landing (gear down), as airlines
   * do at night; the flight deck shows only a faint glow from the instruments.
   */
  private lightCabin(slot: Slot, f: FrameAircraft) {
    const n = this.night;
    const cabin = n * (this.gearDown(f) ? 0.55 : 1);
    const key = Math.round(cabin * 50) * 64 + Math.round(n * 50);
    if (slot.lit === key) return;
    slot.lit = key;
    // Cesium lights models with the sun even when it is below the horizon (no earth shadow), which made aircraft look
    // sunlit at midnight. After dusk only a faint, cool sky light remains, so the lit cabin windows stand out.
    const day = 1 - 0.9 * n;
    slot.model.lightColor = n > 0.001 ? new Cartesian3(day * (1 - 0.15 * n), day * (1 - 0.08 * n), day) : (undefined as unknown as Cartesian3);
    const ibl = slot.model.imageBasedLighting;
    if (ibl) ibl.imageBasedLightingFactor = new Cartesian2(1 - 0.8 * n, 1 - 0.6 * n);
    if (!slot.shader) return;
    const u = slot.glassU ?? (slot.glassU = new Cartesian4());
    const e = modelEntry(slot.id).glass;
    u.x = Math.max(e?.pitch ?? 0.01, 0.002);
    u.y = e?.cockpit ?? 2;
    u.z = cabin;
    u.w = n;
    slot.shader.setUniform('u_glass', u);
  }

  private setGear(slot: Slot, down: boolean) {
    if (slot.gearShown === down) return;
    const node = modelEntry(slot.id).gear ? slot.model.getNode('gear') : undefined;
    if (node) node.show = down;
    slot.gearShown = down;
  }

  private park(hex: string, slot: Slot) {
    slot.model.show = false;
    this.active.delete(hex);
    const arr = this.spare.get(slot.id) ?? [];
    arr.push(slot);
    this.spare.set(slot.id, arr);
  }

  /**
   * A spare model of this type, or undefined while one is being created. Creation is asynchronous: the finished
   * model lands in the spare pool and is picked up on a later frame (the billboard stays visible meanwhile).
   */
  private acquire(id: string): Slot | undefined {
    const spare = this.spare.get(id);
    if (spare?.length) return spare.pop();
    // A few at a time: unpacking a model costs a good part of a frame.
    if (!this.sky.ready || (this.pending.get(id) ?? 0) >= 2 || this.creating >= 3) return undefined;
    this.pending.set(id, (this.pending.get(id) ?? 0) + 1);
    this.creating++;
    const entry = modelEntry(id);
    const shader = entry.livery ? liveryShader(!!entry.paintAttr, entry.glass) : undefined;
    Model.fromGltfAsync({
      url: modelUrl(entry),
      minimumPixelSize: 28,
      maximumScale: 600,
      shadows: ShadowMode.DISABLED,
      show: false,
      customShader: shader,
    })
      .then((model) => {
        this.sky.light(model);
        this.scene.primitives.add(model);
        const slot: Slot = { model, id, ready: false, shader };
        model.readyEvent.addEventListener(() => (slot.ready = true));
        const arr = this.spare.get(id) ?? [];
        arr.push(slot);
        this.spare.set(id, arr);
      })
      .catch((e) => console.warn('[models] failed to load', id, e))
      .finally(() => {
        this.pending.set(id, (this.pending.get(id) ?? 1) - 1);
        this.creating--;
      });
    return undefined;
  }

  release(hex: string) {
    const slot = this.active.get(hex);
    if (slot) this.park(hex, slot);
  }

  destroy() {
    const all = [...this.active.values(), ...[...this.spare.values()].flat()];
    for (const s of all) if (s.model && !s.model.isDestroyed()) this.scene.primitives.remove(s.model);
    this.active.clear();
    this.spare.clear();
  }
}
