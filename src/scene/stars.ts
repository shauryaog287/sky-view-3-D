import {
  BlendOption,
  Cartesian3,
  Color,
  JulianDate,
  Matrix3,
  Matrix4,
  PointPrimitiveCollection,
  Transforms,
  type PointPrimitive,
  type Viewer,
} from 'cesium';
import { bvToKelvin, kelvinToRgb, starLook, type Star } from '../../shared/stars';

/** Stars sit just inside the far plane, beyond the moon, centred on the camera so they never show parallax. */
const SKY_RADIUS_M = 4.6e8;

/**
 * The real night sky: every naked-eye star from the Yale Bright Star Catalogue at its true position (turned with the
 * Earth from the celestial frame every frame), colour from its spectrum and size from its brightness. Replaces
 * Cesium's photographic star box, which turns to noise when zoomed in. Stars fade in through twilight, thin out in
 * haze and near city lights, and the Earth and terrain hide those below the horizon.
 */
export class StarField {
  private readonly points: PointPrimitiveCollection;
  private stars: Star[] = [];
  private prims: PointPrimitive[] = [];
  private colours: Color[] = [];
  private limit = Number.NaN;
  private readonly rot = new Matrix3();
  private readonly tmp = new Matrix4();
  private readonly onPreRender: () => void;
  ready = false;

  constructor(private readonly viewer: Viewer) {
    this.points = viewer.scene.primitives.add(new PointPrimitiveCollection({ blendOption: BlendOption.TRANSLUCENT }));
    this.points.show = false;
    this.onPreRender = () => this.follow();
    viewer.scene.preRender.addEventListener(this.onPreRender);
    void this.load();
  }

  private async load() {
    try {
      const res = await fetch(`${import.meta.env.BASE_URL}stars.json`);
      if (!res.ok) return; // No catalogue built: keep Cesium's star box.
      const data = (await res.json()) as { stars: Star[] };
      this.stars = data.stars;
    } catch {
      return;
    }
    for (const [ra, dec, , bv] of this.stars) {
      const a = (ra * Math.PI) / 180;
      const d = (dec * Math.PI) / 180;
      const [r, g, b] = kelvinToRgb(bvToKelvin(bv));
      const colour = new Color(r, g, b, 0);
      this.colours.push(colour);
      this.prims.push(
        this.points.add({
          position: new Cartesian3(Math.cos(d) * Math.cos(a) * SKY_RADIUS_M, Math.cos(d) * Math.sin(a) * SKY_RADIUS_M, Math.sin(d) * SKY_RADIUS_M),
          color: colour,
          pixelSize: 0,
          show: false,
        }),
      );
    }
    this.ready = true;
    this.points.show = true;
    if (this.viewer.scene.skyBox) this.viewer.scene.skyBox.show = false;
    this.limit = Number.NaN;
  }

  /** Turn the sky with the Earth (celestial → Earth-fixed) and keep it centred on the camera. */
  private follow() {
    if (!this.ready) return;
    const time = this.viewer.clock.currentTime ?? JulianDate.now();
    const icrf = Transforms.computeIcrfToFixedMatrix(time, this.rot) ?? Transforms.computeTemeToPseudoFixedMatrix(time, this.rot);
    Matrix4.fromRotationTranslation(icrf, this.viewer.camera.positionWC, this.tmp);
    this.points.modelMatrix = Matrix4.clone(this.tmp, this.points.modelMatrix);
  }

  /** Show the stars brighter than a limiting magnitude (called about once a second). */
  setLimit(limit: number) {
    if (!this.ready || Math.abs(limit - this.limit) < 0.05) return;
    this.limit = limit;
    for (let i = 0; i < this.stars.length; i++) {
      const p = this.prims[i];
      const look = starLook(this.stars[i][2], limit);
      if (look.size === 0) {
        if (p.show) p.show = false;
        continue;
      }
      p.show = true;
      p.pixelSize = look.size;
      const c = this.colours[i];
      c.alpha = look.alpha;
      p.color = c;
    }
  }

  destroy() {
    this.viewer.scene.preRender.removeEventListener(this.onPreRender);
    this.viewer.scene.primitives.remove(this.points);
  }
}
