import type { Pose } from '../motion/smoother';
import type { FlightPhase } from '../../shared/types';
import { angleDiff, clamp, norm360 } from '../../shared/geo';

/**
 * Draws the flight deck's displays into one canvas atlas that the cockpit model's glass samples (see
 * scripts/blender/cockpit.py, SLOTS). Everything is computed from what the feed tells us about the flight: attitude
 * and speeds from the smoothed pose, engine and configuration figures estimated from the flight phase, traffic from
 * the other aircraft around it. The instrument forms are the conventional ones (attitude ball, tapes, compass arc,
 * engine dials); the layout and lettering are this app's own.
 */

export interface CockpitTraffic {
  /** Bearing from the aircraft, degrees true. */
  brg: number;
  distNm: number;
  /** Altitude relative to the aircraft, feet. */
  relFt: number;
  vrateFpm: number;
}

export interface CockpitWaypoint {
  code: string;
  brg: number;
  distNm: number;
}

export interface CockpitData {
  pose: Pose;
  callsign?: string;
  type?: string;
  phase?: FlightPhase;
  aglFt?: number;
  onGround: boolean;
  origin?: string;
  dest?: CockpitWaypoint;
  airports: CockpitWaypoint[];
  traffic: CockpitTraffic[];
  /** UTC epoch ms (scene clock). */
  utcMs: number;
  /** Surface wind, when the weather layer knows it. */
  wind?: { dir: number; kt: number };
}

const W = 2048;
const H = 1024;
type Rect = readonly [number, number, number, number];
const SLOT: Record<string, Rect> = {
  pfd_c: [0, 0, 512, 512],
  nd_c: [512, 0, 512, 512],
  ewd: [1024, 0, 512, 512],
  sd: [1536, 0, 512, 512],
  nd_f: [0, 512, 512, 512],
  pfd_f: [512, 512, 512, 512],
  mcdu: [1024, 512, 512, 392],
  isis: [1536, 512, 512, 512],
  fcu: [1024, 920, 512, 52],
};

const C = {
  green: '#3fe07a',
  white: '#f2f4f0',
  cyan: '#38d6f0',
  magenta: '#f05ce8',
  amber: '#ffb02e',
  red: '#ff4a3d',
  yellow: '#ffe14a',
  grey: '#9aa3ab',
  sky: '#2a86d8',
  ground: '#8c5a2c',
  lcd: '#ff9f38',
};
const MONO = '"DejaVu Sans Mono", "Consolas", "Menlo", ui-monospace, monospace';
const SANS = '"DejaVu Sans", "Segoe UI", "Helvetica Neue", Arial, sans-serif';

/** ISA density ratio at a pressure altitude (troposphere / lower stratosphere). */
function sigma(altFt: number): number {
  const h = Math.max(0, altFt) * 0.3048;
  if (h < 11_000) return Math.pow(1 - 2.25577e-5 * h, 4.25588);
  return 0.29707 * Math.exp(-(h - 11_000) / 6341.6);
}
/** ISA temperature, kelvin. */
const isaK = (altFt: number) => Math.max(216.65, 288.15 - 0.0019812 * Math.max(0, altFt));

/** Engine and configuration figures a crew would see in each phase (the feed carries none of them). */
function config(phase: FlightPhase | undefined, altFt: number, vs: number, gs: number, onGround: boolean, aglFt?: number) {
  let n1 = 82;
  let flaps = 0;
  let gear = false;
  let thr = 'SPEED';
  let vert = 'ALT';
  let lat = 'NAV';
  let ap = 'AP1';
  switch (phase) {
    case 'ground':
      n1 = gs > 35 ? 30 : 19.5;
      flaps = 0;
      gear = true;
      thr = '';
      vert = '';
      lat = '';
      ap = '';
      break;
    case 'takeoff_roll':
      n1 = 92;
      flaps = 1;
      gear = true;
      thr = 'TOGA';
      vert = 'SRS';
      lat = 'RWY';
      ap = '';
      break;
    case 'climb':
      n1 = altFt < 3000 ? 91 : 88;
      flaps = altFt < 2500 ? 1 : 0;
      gear = (aglFt ?? altFt) < 400;
      thr = 'THR CLB';
      vert = altFt < 3000 ? 'SRS' : 'CLB';
      ap = altFt < 1000 ? '' : 'AP1';
      break;
    case 'cruise':
      n1 = 83;
      vert = 'ALT CRZ';
      break;
    case 'descent':
      n1 = vs < -500 ? 31 : 60;
      thr = vs < -500 ? 'THR IDLE' : 'SPEED';
      vert = vs < -500 ? 'DES' : 'ALT';
      break;
    case 'approach':
      n1 = 52;
      flaps = (aglFt ?? altFt) < 2500 ? 4 : (aglFt ?? altFt) < 5000 ? 2 : 1;
      gear = (aglFt ?? altFt) < 2600;
      vert = (aglFt ?? altFt) < 4000 ? 'G/S' : 'DES';
      lat = (aglFt ?? altFt) < 4000 ? 'LOC' : 'NAV';
      break;
    case 'landing':
      n1 = onGround ? 70 : 40;
      flaps = 4;
      gear = true;
      thr = onGround ? 'REV' : 'SPEED';
      vert = onGround ? '' : 'FLARE';
      lat = onGround ? '' : 'ROLL OUT';
      ap = '';
      break;
    default:
      if (onGround) {
        n1 = 19.5;
        gear = true;
      }
  }
  return { n1, flaps, gear, thr, vert, lat, ap };
}

const FLAP_LABEL = ['0', '1+F', '2', '3', 'FULL'];

function pad(n: number, w: number) {
  const s = String(Math.round(Math.abs(n)));
  return s.length >= w ? s : '0'.repeat(w - s.length) + s;
}

/**
 * The display atlas. `draw()` repaints what is due and reports whether the canvas changed (so the caller re-uploads
 * the texture only then). `scale` 0.5 halves the canvas for phones.
 */
export class CockpitDisplays {
  readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly scale: number;
  private lastSlow = 0;
  private lastMcdu = 0;
  private lastIas?: number;
  private lastIasT = 0;
  private trend = 0;
  private n1 = [20, 20];
  private lastT = 0;
  private fuelKg = 0;
  private selAlt = 0;

  constructor(scale = 1) {
    this.scale = scale;
    this.canvas = document.createElement('canvas');
    this.canvas.width = W * scale;
    this.canvas.height = H * scale;
    this.ctx = this.canvas.getContext('2d', { alpha: false })!;
    this.ctx.fillStyle = '#000';
    this.ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
  }

  get width() {
    return this.canvas.width;
  }
  get height() {
    return this.canvas.height;
  }

  draw(d: CockpitData, now: number): boolean {
    const p = d.pose;
    const alt = p.altFt ?? 0;
    const dt = this.lastT ? clamp((now - this.lastT) / 1000, 0, 1) : 0;
    this.lastT = now;
    // Indicated airspeed from ground speed (no wind aloft in the feed): TAS ≈ GS, IAS ≈ TAS·√σ.
    const sg = sigma(alt);
    const ias = d.onGround ? p.gsKt : p.gsKt * Math.sqrt(sg);
    const mach = p.gsKt / (661.47 * Math.sqrt(isaK(alt) / 288.15));
    if (this.lastIas !== undefined && now > this.lastIasT) {
      const acc = (ias - this.lastIas) / ((now - this.lastIasT) / 1000);
      this.trend += (acc * 10 - this.trend) * clamp(dt * 1.5, 0, 1);
    }
    this.lastIas = ias;
    this.lastIasT = now;
    const cfg = config(d.phase, alt, p.vrateFpm, p.gsKt, d.onGround, d.aglFt);
    // Spool the engines towards the phase's thrust.
    for (let i = 0; i < 2; i++) this.n1[i] += (cfg.n1 + (i ? 0.3 : 0) - this.n1[i]) * clamp(dt * 0.6, 0, 1);
    if (!this.fuelKg) this.fuelKg = d.phase === 'cruise' ? 9800 : d.phase === 'approach' || d.phase === 'landing' ? 3400 : 12_600;
    this.fuelKg = Math.max(900, this.fuelKg - (this.n1[0] / 100) ** 3 * 2 * 1.4 * dt);
    // Selected altitude: the next round thousand in the direction of travel, or the current level.
    const target = p.vrateFpm > 400 ? Math.ceil((alt + 500) / 1000) * 1000 : p.vrateFpm < -400 ? Math.floor((alt - 500) / 1000) * 1000 : Math.round(alt / 100) * 100;
    if (Math.abs(target - this.selAlt) > 50) this.selAlt = target;
    const s = { ias, mach, cfg, alt };

    this.pfd(SLOT.pfd_c, d, s);
    this.pfd(SLOT.pfd_f, d, s);
    this.isis(SLOT.isis, d, s);
    this.fcu(SLOT.fcu, d, s);
    if (now - this.lastSlow > 250) {
      this.lastSlow = now;
      this.nd(SLOT.nd_c, d, s);
      this.nd(SLOT.nd_f, d, s);
      this.ewd(SLOT.ewd, d, s);
      this.sd(SLOT.sd, d, s);
    }
    if (now - this.lastMcdu > 1000) {
      this.lastMcdu = now;
      this.mcdu(SLOT.mcdu, d, s);
    }
    return true;
  }

  /** Clip to a slot and use 512-unit coordinates inside it. */
  private begin(r: Rect) {
    const c = this.ctx;
    const k = this.scale;
    c.setTransform(k, 0, 0, k, r[0] * k, r[1] * k);
    c.save();
    c.beginPath();
    c.rect(0, 0, r[2], r[3]);
    c.clip();
    c.fillStyle = '#000';
    c.fillRect(0, 0, r[2], r[3]);
    c.lineCap = 'round';
    c.lineJoin = 'round';
    return c;
  }

  private end() {
    this.ctx.restore();
  }

  private text(t: string, x: number, y: number, color: string, size = 20, align: CanvasTextAlign = 'left', font = MONO) {
    const c = this.ctx;
    c.font = `bold ${size}px ${font}`;
    c.textAlign = align;
    c.textBaseline = 'middle';
    c.fillStyle = color;
    c.fillText(t, x, y);
  }

  // ── Primary flight display ────────────────────────────────────────────────────────────────────────────────────

  private pfd(r: Rect, d: CockpitData, s: { ias: number; mach: number; cfg: ReturnType<typeof config>; alt: number }) {
    const c = this.begin(r);
    const p = d.pose;
    const cx = 256;
    const cy = 244;
    const PX = 6.2; // px per degree of pitch
    // Attitude: sky and ground, rotated with bank, shifted with pitch.
    c.save();
    c.beginPath();
    c.roundRect(118, 112, 276, 268, 28);
    c.clip();
    c.translate(cx, cy);
    c.rotate((-p.roll * Math.PI) / 180);
    c.translate(0, p.pitch * PX);
    c.fillStyle = C.sky;
    c.fillRect(-400, -800, 800, 800);
    c.fillStyle = C.ground;
    c.fillRect(-400, 0, 800, 800);
    c.strokeStyle = C.white;
    c.lineWidth = 2.5;
    c.beginPath();
    c.moveTo(-400, 0);
    c.lineTo(400, 0);
    c.stroke();
    // Pitch ladder.
    c.lineWidth = 2;
    for (let deg = -30; deg <= 30; deg += 2.5) {
      if (!deg) continue;
      const y = -deg * PX;
      const major = deg % 10 === 0;
      const w = major ? 46 : deg % 5 === 0 ? 26 : 12;
      c.beginPath();
      c.moveTo(-w, y);
      c.lineTo(w, y);
      c.stroke();
      if (major) {
        this.text(String(Math.abs(deg)), -w - 16, y, C.white, 15, 'center');
        this.text(String(Math.abs(deg)), w + 16, y, C.white, 15, 'center');
      }
    }
    c.restore();
    // Bank scale and sky pointer.
    c.strokeStyle = C.white;
    c.lineWidth = 2.5;
    c.beginPath();
    c.arc(cx, cy, 118, (-90 - 45) * (Math.PI / 180), (-90 + 45) * (Math.PI / 180));
    c.stroke();
    for (const a of [-45, -30, -20, -10, 0, 10, 20, 30, 45]) {
      const rad = ((a - 90) * Math.PI) / 180;
      const len = a % 30 === 0 ? 14 : 8;
      c.beginPath();
      c.moveTo(cx + Math.cos(rad) * 118, cy + Math.sin(rad) * 118);
      c.lineTo(cx + Math.cos(rad) * (118 + len), cy + Math.sin(rad) * (118 + len));
      c.stroke();
    }
    c.save();
    c.translate(cx, cy);
    c.rotate((-p.roll * Math.PI) / 180);
    c.fillStyle = Math.abs(p.roll) > 33 ? C.amber : C.yellow;
    c.beginPath();
    c.moveTo(0, -116);
    c.lineTo(-10, -100);
    c.lineTo(10, -100);
    c.closePath();
    c.fill();
    c.restore();
    // Aircraft symbol.
    c.fillStyle = '#000';
    c.strokeStyle = C.yellow;
    c.lineWidth = 3.5;
    for (const sgn of [-1, 1]) {
      c.beginPath();
      c.moveTo(cx + sgn * 92, cy);
      c.lineTo(cx + sgn * 40, cy);
      c.lineTo(cx + sgn * 40, cy + 14);
      c.stroke();
    }
    c.strokeRect(cx - 5, cy - 5, 10, 10);
    // Radio altitude near the ground.
    const agl = d.aglFt;
    if (agl !== undefined && agl < 2500 && !d.onGround) this.text(String(Math.round(agl / 10) * 10), cx, 356, agl < 400 ? C.amber : C.green, 24, 'center');

    // Speed tape.
    const ias = s.ias;
    c.fillStyle = '#23272b';
    c.fillRect(26, 112, 78, 268);
    c.save();
    c.beginPath();
    c.rect(26, 112, 78, 268);
    c.clip();
    c.strokeStyle = C.white;
    c.lineWidth = 2;
    const KPX = 4.2;
    for (let v = Math.floor((ias - 40) / 10) * 10; v <= ias + 40; v += 10) {
      if (v < 30) continue;
      const y = cy - (v - ias) * KPX;
      c.beginPath();
      c.moveTo(92, y);
      c.lineTo(104, y);
      c.stroke();
      if (v % 20 === 0) this.text(pad(v, 3), 86, y, C.white, 19, 'right');
    }
    // Overspeed (barber pole) and stall band, roughly.
    const vmo = s.alt > 25_000 ? Math.min(340, 0.82 * 661.47 * Math.sqrt(isaK(s.alt) / 288.15) * Math.sqrt(sigma(s.alt)) + 10) : 340;
    c.fillStyle = C.red;
    for (let v = vmo; v < ias + 60; v += 8) c.fillRect(98, cy - (v - ias) * KPX - 8, 6, 4);
    c.restore();
    // Trend arrow.
    if (Math.abs(this.trend) > 2) {
      const y1 = cy - clamp(this.trend, -40, 40) * KPX;
      c.strokeStyle = C.yellow;
      c.lineWidth = 2.5;
      c.beginPath();
      c.moveTo(110, cy);
      c.lineTo(110, y1);
      c.moveTo(104, y1 + (this.trend > 0 ? 8 : -8));
      c.lineTo(110, y1);
      c.lineTo(116, y1 + (this.trend > 0 ? 8 : -8));
      c.stroke();
    }
    c.fillStyle = C.yellow;
    c.fillRect(20, cy - 2, 96, 4);
    if (s.mach > 0.45 && !d.onGround) this.text('.' + pad(s.mach * 1000, 3).slice(0, 3).replace(/^0/, ''), 64, 400, C.green, 22, 'center');

    // Altitude tape.
    const alt = s.alt;
    c.fillStyle = '#23272b';
    c.fillRect(404, 112, 64, 268);
    c.save();
    c.beginPath();
    c.rect(404, 112, 64, 268);
    c.clip();
    const APX = 0.24;
    c.strokeStyle = C.white;
    c.lineWidth = 2;
    for (let a = Math.floor((alt - 600) / 100) * 100; a <= alt + 600; a += 100) {
      const y = cy - (a - alt) * APX;
      c.beginPath();
      c.moveTo(404, y);
      c.lineTo(414, y);
      c.stroke();
      if (a % 500 === 0) this.text(pad(Math.floor(a / 100), 3), 420, y, C.white, 18, 'left');
    }
    // Selected altitude bug.
    const ys = clamp(cy - (this.selAlt - alt) * APX, 112, 380);
    c.fillStyle = C.cyan;
    c.fillRect(404, ys - 5, 6, 10);
    c.restore();
    this.text(String(this.selAlt), 436, 98, C.cyan, 18, 'center');
    // Readout window.
    c.fillStyle = '#000';
    c.strokeStyle = C.yellow;
    c.lineWidth = 2.5;
    c.beginPath();
    c.rect(398, cy - 18, 92, 36);
    c.fill();
    c.stroke();
    this.text(String(Math.round(alt / 20) * 20).padStart(5, ' '), 488, cy, C.green, 24, 'right');
    this.text(alt > 18_000 ? 'STD' : 'QNH', 436, 400, C.cyan, 18, 'center');

    // Vertical speed.
    const vs = p.vrateFpm;
    const vsY = (v: number) => cy - Math.sign(v) * Math.min(120, Math.sqrt(Math.min(Math.abs(v), 6000) / 6000) * 120);
    c.fillStyle = '#23272b';
    c.fillRect(472, 124, 34, 240);
    c.strokeStyle = C.white;
    c.lineWidth = 1.5;
    for (const v of [-6000, -2000, -1000, -500, 500, 1000, 2000, 6000]) {
      c.beginPath();
      c.moveTo(472, vsY(v));
      c.lineTo(480, vsY(v));
      c.stroke();
    }
    c.strokeStyle = Math.abs(vs) > 6000 ? C.amber : C.green;
    c.lineWidth = 3;
    c.beginPath();
    c.moveTo(506, cy);
    c.lineTo(478, vsY(vs));
    c.stroke();
    if (Math.abs(vs) > 200) this.text(pad(vs / 100, 2), 489, vs > 0 ? 112 : 376, C.green, 15, 'center');

    // Heading tape.
    const hdg = norm360(p.heading);
    c.fillStyle = '#23272b';
    c.fillRect(126, 420, 260, 44);
    c.save();
    c.beginPath();
    c.rect(126, 420, 260, 44);
    c.clip();
    c.strokeStyle = C.white;
    c.lineWidth = 2;
    for (let h = Math.floor((hdg - 25) / 5) * 5; h <= hdg + 25; h += 5) {
      const x = cx + angleDiff(hdg, norm360(h)) * 5.2;
      c.beginPath();
      c.moveTo(x, 420);
      c.lineTo(x, h % 10 === 0 ? 432 : 427);
      c.stroke();
      if (h % 10 === 0) this.text(pad(norm360(h) / 10, 2).replace(/^36$/, '00'), x, 448, C.white, 17, 'center');
    }
    c.restore();
    c.fillStyle = C.yellow;
    c.fillRect(cx - 2, 414, 4, 26);

    // Flight mode annunciators.
    c.strokeStyle = '#5b636b';
    c.lineWidth = 1.5;
    for (const x of [102, 204, 306, 408]) {
      c.beginPath();
      c.moveTo(x, 8);
      c.lineTo(x, 72);
      c.stroke();
    }
    const cfg = s.cfg;
    this.text(cfg.thr, 51, 24, cfg.thr === 'TOGA' || cfg.thr === 'REV' ? C.white : C.green, 17, 'center');
    this.text(cfg.vert, 153, 24, C.green, 17, 'center');
    this.text(cfg.lat, 255, 24, C.green, 17, 'center');
    this.text(cfg.lat === 'LOC' ? 'CAT 3' : '', 357, 24, C.white, 15, 'center');
    this.text(cfg.ap, 460, 24, C.white, 17, 'center');
    this.text(cfg.ap ? '1 FD 2' : '', 460, 46, C.white, 15, 'center');
    this.text(cfg.thr && !d.onGround ? 'A/THR' : '', 460, 66, C.white, 15, 'center');
    this.end();
  }

  // ── Navigation display (arc mode) ─────────────────────────────────────────────────────────────────────────────

  private nd(r: Rect, d: CockpitData, s: { ias: number }) {
    const c = this.begin(r);
    const p = d.pose;
    const hdg = norm360(p.heading);
    const cx = 256;
    const cy = 440;
    const R = 330;
    const alt = p.altFt ?? 0;
    const range = d.onGround ? 10 : alt < 6000 ? 10 : alt < 14_000 ? 20 : alt < 26_000 ? 40 : 80;
    const toXY = (brg: number, distNm: number) => {
      const a = ((angleDiff(hdg, brg) - 90) * Math.PI) / 180;
      const rr = (distNm / range) * R;
      return [cx + Math.cos(a) * rr, cy + Math.sin(a) * rr] as const;
    };
    // Compass arc.
    c.strokeStyle = C.white;
    c.lineWidth = 2.5;
    c.beginPath();
    c.arc(cx, cy, R, (-90 - 50) * (Math.PI / 180), (-90 + 50) * (Math.PI / 180));
    c.stroke();
    for (let h = Math.ceil((hdg - 50) / 5) * 5; h <= hdg + 50; h += 5) {
      const a = ((angleDiff(hdg, norm360(h)) - 90) * Math.PI) / 180;
      const len = h % 10 === 0 ? 14 : 7;
      c.beginPath();
      c.moveTo(cx + Math.cos(a) * R, cy + Math.sin(a) * R);
      c.lineTo(cx + Math.cos(a) * (R - len), cy + Math.sin(a) * (R - len));
      c.stroke();
      if (h % 30 === 0) {
        const t = String(norm360(h) / 10);
        this.text(t === '0' ? '0' : t, cx + Math.cos(a) * (R - 32), cy + Math.sin(a) * (R - 32), C.white, 20, 'center');
      }
    }
    // Inner range arc (dashed).
    c.setLineDash([6, 8]);
    c.lineWidth = 1.5;
    c.beginPath();
    c.arc(cx, cy, R / 2, (-90 - 50) * (Math.PI / 180), (-90 + 50) * (Math.PI / 180));
    c.stroke();
    c.setLineDash([]);
    this.text(String(range / 2), cx - (R / 2) * Math.sin((50 * Math.PI) / 180) - 18, cy - (R / 2) * Math.cos((50 * Math.PI) / 180), C.cyan, 16, 'center');
    // Lubber line and heading readout.
    c.fillStyle = C.yellow;
    c.fillRect(cx - 2, cy - R - 26, 4, 22);
    c.fillStyle = '#000';
    c.strokeStyle = C.white;
    c.lineWidth = 2;
    c.strokeRect(cx - 32, 20, 64, 30);
    this.text(pad(hdg, 3).replace(/^360$/, '000'), cx, 35, C.green, 22, 'center');

    c.save();
    c.beginPath();
    c.arc(cx, cy, R - 2, 0, Math.PI * 2);
    c.clip();
    // Airports in range (cyan) and the destination (magenta, with the active leg in green).
    for (const a of d.airports) {
      if (a.distNm > range * 1.05 || (d.dest && a.code === d.dest.code)) continue;
      const [x, y] = toXY(a.brg, a.distNm);
      c.strokeStyle = C.magenta;
      c.lineWidth = 2;
      c.beginPath();
      c.arc(x, y, 6, 0, Math.PI * 2);
      c.stroke();
      this.text(a.code, x + 10, y - 10, C.white, 15);
    }
    if (d.dest) {
      const [x, y] = toXY(d.dest.brg, Math.min(d.dest.distNm, range * 1.6));
      c.strokeStyle = C.green;
      c.lineWidth = 2.5;
      c.beginPath();
      c.moveTo(cx, cy);
      c.lineTo(x, y);
      c.stroke();
      if (d.dest.distNm < range * 1.05) {
        c.strokeStyle = C.magenta;
        c.beginPath();
        c.moveTo(x, y - 9);
        c.lineTo(x + 9, y);
        c.lineTo(x, y + 9);
        c.lineTo(x - 9, y);
        c.closePath();
        c.stroke();
        this.text(d.dest.code, x + 12, y - 12, C.magenta, 16);
      }
    }
    // Traffic.
    for (const t of d.traffic) {
      if (t.distNm > range) continue;
      const [x, y] = toXY(t.brg, t.distNm);
      const close = Math.abs(t.relFt) < 1200 && t.distNm < 6;
      const ta = Math.abs(t.relFt) < 850 && t.distNm < 3.3;
      c.fillStyle = ta ? C.amber : C.white;
      c.strokeStyle = ta ? C.amber : C.white;
      c.lineWidth = 2;
      c.beginPath();
      if (ta) c.arc(x, y, 7, 0, Math.PI * 2);
      else {
        c.moveTo(x, y - 8);
        c.lineTo(x + 8, y);
        c.lineTo(x, y + 8);
        c.lineTo(x - 8, y);
        c.closePath();
      }
      if (close || ta) c.fill();
      else c.stroke();
      const rel = Math.round(t.relFt / 100);
      this.text((rel > 0 ? '+' : rel < 0 ? '-' : ' ') + pad(rel, 2), x, rel >= 0 ? y - 17 : y + 17, ta ? C.amber : C.white, 14, 'center');
      if (Math.abs(t.vrateFpm) > 500) {
        const up = t.vrateFpm > 0;
        c.beginPath();
        c.moveTo(x + 14, y + (up ? 6 : -6));
        c.lineTo(x + 14, y + (up ? -6 : 6));
        c.lineTo(x + 10, y + (up ? -2 : 2));
        c.moveTo(x + 14, y + (up ? -6 : 6));
        c.lineTo(x + 18, y + (up ? -2 : 2));
        c.stroke();
      }
    }
    c.restore();
    // Own aircraft.
    c.strokeStyle = C.yellow;
    c.lineWidth = 3.5;
    c.beginPath();
    c.moveTo(cx, cy - 18);
    c.lineTo(cx, cy + 16);
    c.moveTo(cx - 16, cy - 4);
    c.lineTo(cx + 16, cy - 4);
    c.moveTo(cx - 7, cy + 12);
    c.lineTo(cx + 7, cy + 12);
    c.stroke();
    // Corner data.
    this.text('GS', 12, 22, C.white, 16);
    this.text(String(Math.round(p.gsKt)), 44, 22, C.green, 20);
    this.text('TAS', 96, 22, C.white, 16);
    this.text(d.onGround ? '---' : String(Math.round(p.gsKt)), 136, 22, C.green, 20);
    if (d.wind) this.text(`${pad(d.wind.dir, 3)}/${Math.round(d.wind.kt)}`, 12, 48, C.green, 18);
    if (d.dest) {
      this.text(d.dest.code, 500, 22, C.white, 19, 'right');
      this.text(`${Math.round(d.dest.distNm)} NM`, 500, 46, C.green, 18, 'right');
      if (p.gsKt > 60) {
        const eta = new Date(d.utcMs + (d.dest.distNm / p.gsKt) * 3_600_000);
        this.text(`${pad(eta.getUTCHours(), 2)}${pad(eta.getUTCMinutes(), 2)}`, 500, 70, C.green, 18, 'right');
      }
    }
    this.text(d.onGround || (d.aglFt ?? 9e9) < 1000 ? 'TA ONLY' : 'TCAS', 12, 492, d.onGround ? C.white : C.cyan, 16);
    this.text(`${range}`, 500, 492, C.cyan, 16, 'right');
    void s;
    this.end();
  }

  // ── Engine / warning display ──────────────────────────────────────────────────────────────────────────────────

  private ewd(r: Rect, d: CockpitData, s: { cfg: ReturnType<typeof config>; alt: number }) {
    const c = this.begin(r);
    const dial = (x: number, y: number, rad: number, v: number, max: number, label: string, digits: string, warn: number) => {
      const a0 = (Math.PI * 7) / 6;
      const span = (Math.PI * 4) / 3;
      c.strokeStyle = C.white;
      c.lineWidth = 3;
      c.beginPath();
      c.arc(x, y, rad, a0 - span + Math.PI, a0 + Math.PI - span + span, false);
      c.stroke();
      const ang = (f: number) => a0 + Math.PI - span + span * f + Math.PI;
      c.beginPath();
      c.arc(x, y, rad, ang(-0.5), ang(-0.5));
      c.stroke();
      // Scale from 7 o'clock round to 3 o'clock.
      const start = Math.PI * 0.75;
      const sweep = Math.PI * 1.25;
      c.beginPath();
      c.strokeStyle = C.white;
      c.arc(x, y, rad, start, start + sweep);
      c.stroke();
      c.strokeStyle = C.red;
      c.beginPath();
      c.arc(x, y, rad, start + sweep * (warn / max), start + sweep);
      c.stroke();
      const f = clamp(v / max, 0, 1);
      c.strokeStyle = C.green;
      c.lineWidth = 4;
      c.beginPath();
      c.moveTo(x, y);
      c.lineTo(x + Math.cos(start + sweep * f) * (rad - 4), y + Math.sin(start + sweep * f) * (rad - 4));
      c.stroke();
      c.strokeStyle = '#5b636b';
      c.lineWidth = 2;
      c.strokeRect(x + 6, y + 8, rad - 2, 28);
      this.text(digits, x + rad + 2, y + 22, C.green, 22, 'right');
      this.text(label, x, y + rad + 4, C.cyan, 0.1);
    };
    const n1 = this.n1;
    for (let i = 0; i < 2; i++) {
      const x = i ? 372 : 140;
      dial(x, 98, 70, n1[i], 110, '', n1[i].toFixed(1), 104);
      const egt = 380 + n1[i] * 5.2 + (s.cfg.thr === 'TOGA' ? 60 : 0);
      dial(x, 236, 50, egt, 1100, '', String(Math.round(egt / 5) * 5), 950);
    }
    this.text('N1', 256, 90, C.white, 20, 'center');
    this.text('%', 256, 112, C.cyan, 16, 'center');
    this.text('EGT', 256, 230, C.white, 20, 'center');
    this.text('°C', 256, 252, C.cyan, 16, 'center');
    const n2 = n1.map((v) => 58 + v * 0.42);
    const ff = n1.map((v) => Math.round((Math.pow(v / 100, 3) * 3400 * Math.sqrt(sigma(s.alt)) + 300) / 20) * 20);
    this.text('N2', 256, 316, C.white, 18, 'center');
    this.text('%', 256, 336, C.cyan, 14, 'center');
    this.text(n2[0].toFixed(1), 150, 322, C.green, 22, 'center');
    this.text(n2[1].toFixed(1), 362, 322, C.green, 22, 'center');
    this.text('FF', 256, 368, C.white, 18, 'center');
    this.text('KG/H', 256, 388, C.cyan, 14, 'center');
    this.text(String(ff[0]), 150, 374, C.green, 22, 'center');
    this.text(String(ff[1]), 362, 374, C.green, 22, 'center');
    c.strokeStyle = '#5b636b';
    c.lineWidth = 2;
    c.beginPath();
    c.moveTo(10, 412);
    c.lineTo(502, 412);
    c.stroke();
    this.text('FOB', 16, 434, C.white, 18);
    this.text(`${Math.round(this.fuelKg / 10) * 10} KG`, 70, 434, C.green, 20);
    // Slats / flaps.
    const fl = s.cfg.flaps;
    this.text('S', 330, 434, C.white, 16, 'center');
    this.text('F', 470, 434, C.white, 16, 'center');
    c.fillStyle = C.green;
    c.beginPath();
    c.moveTo(398, 428);
    c.lineTo(412, 424);
    c.lineTo(412, 432);
    c.closePath();
    c.fill();
    c.strokeStyle = C.green;
    c.lineWidth = 3;
    c.beginPath();
    c.moveTo(352 - fl * 6, 432 + fl * 3);
    c.lineTo(382, 432);
    c.moveTo(422, 432);
    c.lineTo(448 + fl * 6, 432 + fl * 4);
    c.stroke();
    this.text(FLAP_LABEL[fl] ?? '0', 400, 456, C.green, 18, 'center');
    // Memo.
    const memo: [string, string][] = [];
    if (s.cfg.gear && !d.onGround) memo.push(['LDG GEAR DN', C.green]);
    if (s.alt < 10_000 || d.onGround) memo.push(['SEAT BELTS', C.green]);
    if (d.phase === 'approach' || d.phase === 'landing') memo.push(['LDG LT', C.green], ['SPLRS ARMED', C.green]);
    if (d.phase === 'cruise') memo.push(['CRZ FL ' + pad(Math.round(s.alt / 1000) * 10, 3), C.green]);
    if (d.onGround && d.pose.gsKt < 30) memo.push(['PARK BRK', C.green]);
    memo.slice(0, 3).forEach(([t, col], i) => this.text(t, 16, 470 + i * 18, col, 16));
    this.end();
  }

  // ── System display (cruise page) ──────────────────────────────────────────────────────────────────────────────

  private sd(r: Rect, d: CockpitData, s: { alt: number }) {
    const c = this.begin(r);
    const alt = s.alt;
    const cabAlt = d.onGround ? 0 : Math.round(clamp(alt * 0.16, 0, 8000) / 50) * 50;
    const dp = d.onGround ? 0 : clamp((alt - cabAlt) / 4300, 0, 8.6);
    this.text('CRUISE', 256, 24, C.white, 22, 'center');
    c.strokeStyle = C.white;
    c.lineWidth = 2;
    c.beginPath();
    c.moveTo(214, 38);
    c.lineTo(298, 38);
    c.stroke();
    this.text('ENG', 20, 70, C.white, 18);
    this.text('F.USED', 256, 96, C.white, 16, 'center');
    this.text('KG', 256, 116, C.cyan, 14, 'center');
    const used = Math.max(0, Math.round((12_600 - this.fuelKg) / 2 / 10) * 10);
    this.text(String(used), 150, 106, C.green, 20, 'center');
    this.text(String(used + 20), 362, 106, C.green, 20, 'center');
    this.text('OIL', 256, 148, C.white, 16, 'center');
    this.text('QT', 256, 168, C.cyan, 14, 'center');
    this.text('15.5', 150, 158, C.green, 20, 'center');
    this.text('15.0', 362, 158, C.green, 20, 'center');
    this.text('VIB  N1', 256, 200, C.white, 16, 'center');
    this.text('0.8', 150, 200, C.green, 20, 'center');
    this.text('0.9', 362, 200, C.green, 20, 'center');
    c.strokeStyle = '#5b636b';
    c.beginPath();
    c.moveTo(10, 232);
    c.lineTo(502, 232);
    c.stroke();
    this.text('AIR', 20, 256, C.white, 18);
    this.text('LDG ELEV', 120, 286, C.white, 16);
    this.text('AUTO', 260, 286, C.green, 16);
    this.text('ΔP', 360, 286, C.white, 16);
    this.text(dp.toFixed(1), 470, 286, C.green, 20, 'right');
    this.text('CAB V/S', 120, 318, C.white, 16);
    this.text(String(Math.round(clamp(d.pose.vrateFpm * 0.16, -750, 750) / 50) * 50), 300, 318, C.green, 20, 'right');
    this.text('FT/MIN', 312, 318, C.cyan, 14);
    this.text('CAB ALT', 120, 350, C.white, 16);
    this.text(String(cabAlt), 300, 350, C.green, 20, 'right');
    this.text('FT', 312, 350, C.cyan, 14);
    this.text('CKPT 22   FWD 23   AFT 22  °C', 256, 392, C.green, 16, 'center');
    c.beginPath();
    c.moveTo(10, 418);
    c.lineTo(502, 418);
    c.stroke();
    const sat = Math.round(isaK(alt) - 273.15);
    const tat = Math.round(sat + (d.pose.gsKt / 1.94384) ** 2 / 2010);
    const t = new Date(d.utcMs);
    this.text(`TAT ${tat > 0 ? '+' : ''}${tat} °C`, 20, 446, C.green, 16);
    this.text(`SAT ${sat > 0 ? '+' : ''}${sat} °C`, 20, 470, C.green, 16);
    this.text(`${pad(t.getUTCHours(), 2)} ${pad(t.getUTCMinutes(), 2)}`, 256, 458, C.green, 24, 'center');
    this.text('UTC', 256, 484, C.cyan, 13, 'center');
    this.text('GW', 380, 458, C.white, 16);
    this.text(String(Math.round((42_000 + this.fuelKg + 14_000) / 100) * 100), 500, 458, C.green, 18, 'right');
    this.end();
  }

  // ── Control and display unit (progress page) ──────────────────────────────────────────────────────────────────

  private mcdu(r: Rect, d: CockpitData, s: { alt: number }) {
    const c = this.begin(r);
    const L = (row: number) => 22 + row * 29;
    const cs = (d.callsign ?? '').trim() || '-----';
    this.text(cs, 16, L(0), C.green, 20);
    this.text('PROGRESS', 340, L(0), C.white, 22, 'center');
    const fl = Math.round(s.alt / 100);
    this.text(' CRZ        OPT     REC MAX', 8, L(1), C.white, 16);
    this.text(d.phase === 'cruise' ? `FL${pad(fl, 3)}` : 'FL350', 16, L(2), C.cyan, 22);
    this.text('FL370', 210, L(2), C.green, 22);
    this.text('FL390', 494, L(2), C.magenta, 22, 'right');
    this.text('<REPORT', 8, L(4), C.white, 22);
    this.text(' POSITION UPDATE AT', 8, L(5), C.white, 16);
    this.text('*[    ]', 8, L(6), C.cyan, 22);
    this.text(' BRG / DIST', 8, L(7), C.white, 16);
    this.text('TO', 494, L(7), C.white, 16, 'right');
    if (d.dest) {
      this.text(`${pad(d.dest.brg, 3)}°/${Math.round(d.dest.distNm)}`, 16, L(8), C.green, 22);
      this.text(d.dest.code, 494, L(8), C.green, 22, 'right');
    } else {
      this.text('---°/----', 16, L(8), C.white, 22);
      this.text('[    ]', 494, L(8), C.cyan, 22, 'right');
    }
    this.text(' REQUIRED ACCUR ESTIMATED', 8, L(10), C.white, 16);
    this.text('3.7NM', 16, L(11), C.cyan, 22);
    this.text('HIGH', 256, L(11), C.green, 22, 'center');
    this.text('0.08NM', 494, L(11), C.green, 22, 'right');
    void W;
    this.end();
  }

  // ── Glareshield selector windows ──────────────────────────────────────────────────────────────────────────────

  private fcu(r: Rect, d: CockpitData, s: { ias: number; mach: number; alt: number }) {
    const c = this.begin(r);
    const p = d.pose;
    const win = (i: number, label: string, value: string) => {
      const x = i * 128;
      c.fillStyle = '#0a0805';
      c.fillRect(x + 2, 0, 124, 52);
      this.text(label, x + 8, 12, C.lcd, 11, 'left', SANS);
      this.text(value, x + 120, 32, C.lcd, 28, 'right');
    };
    win(0, s.mach > 0.6 ? 'MACH' : 'SPD', d.onGround ? '---' : s.mach > 0.6 ? s.mach.toFixed(2).slice(1) : String(Math.round(s.ias / 5) * 5));
    win(1, 'HDG', pad(Math.round(norm360(p.heading)), 3).replace(/^360$/, '000'));
    win(2, 'ALT', String(this.selAlt).padStart(5, '0'));
    win(3, 'V/S', Math.abs(p.vrateFpm) < 200 ? '-----' : (p.vrateFpm > 0 ? '+' : '-') + pad(Math.round(Math.abs(p.vrateFpm) / 100), 2) + 'oo');
    this.end();
  }

  // ── Standby instrument ────────────────────────────────────────────────────────────────────────────────────────

  private isis(r: Rect, d: CockpitData, s: { ias: number; alt: number }) {
    const c = this.begin(r);
    const p = d.pose;
    const cx = 256;
    const cy = 256;
    c.save();
    c.beginPath();
    c.rect(110, 60, 292, 392);
    c.clip();
    c.translate(cx, cy);
    c.rotate((-p.roll * Math.PI) / 180);
    c.translate(0, p.pitch * 8);
    c.fillStyle = C.sky;
    c.fillRect(-500, -900, 1000, 900);
    c.fillStyle = C.ground;
    c.fillRect(-500, 0, 1000, 900);
    c.strokeStyle = C.white;
    c.lineWidth = 3;
    c.beginPath();
    c.moveTo(-500, 0);
    c.lineTo(500, 0);
    for (const deg of [-20, -10, 10, 20]) {
      c.moveTo(-40, -deg * 8);
      c.lineTo(40, -deg * 8);
    }
    c.stroke();
    c.restore();
    c.strokeStyle = C.yellow;
    c.lineWidth = 6;
    c.beginPath();
    c.moveTo(cx - 90, cy);
    c.lineTo(cx - 34, cy);
    c.moveTo(cx + 34, cy);
    c.lineTo(cx + 90, cy);
    c.stroke();
    c.fillStyle = '#000';
    c.fillRect(0, 0, 108, 512);
    c.fillRect(404, 0, 108, 512);
    this.text(String(Math.round(s.ias)), 54, cy, C.white, 34, 'center');
    this.text(String(Math.round(s.alt / 10) * 10), 458, cy, C.white, 30, 'center');
    this.text(pad(norm360(p.heading), 3), cx, 488, C.white, 30, 'center');
    this.end();
  }
}
