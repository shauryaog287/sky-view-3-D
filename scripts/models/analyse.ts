/**
 * Shape analysis for imported aircraft models (scripts/import-model.ts). Third-party models come as arbitrary meshes
 * in arbitrary axes; the app needs to know which way the nose points, and which vertices are fuselage, fin, winglets,
 * engine cowls and landing gear, so airline paint schemes and gear retraction work on them like on generated models.
 * Everything here is pure geometry on vertex arrays. No glTF types.
 */

export type V3 = [number, number, number];

export interface AxisGuess {
  /** Nose and top directions in the source axes (unit axis vectors). */
  fwd: V3;
  up: V3;
}

function bounds(pos: ArrayLike<number>): { min: V3; max: V3 } {
  const min: V3 = [Infinity, Infinity, Infinity];
  const max: V3 = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < pos.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      const v = pos[i + k];
      if (v < min[k]) min[k] = v;
      if (v > max[k]) max[k] = v;
    }
  }
  return { min, max };
}

function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const s = values.slice().sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.round(p * (s.length - 1))))];
}

/**
 * Finds the nose and top directions of an aircraft point cloud.
 * Height is the smallest extent. Of the other two axes the wingspan is the one the model is mirror-symmetric along.
 * The tail is the end with the tall fin, and the fin points up.
 */
export function detectAxes(pos: ArrayLike<number>): AxisGuess {
  const { min, max } = bounds(pos);
  const ext = [0, 1, 2].map((k) => max[k] - min[k]);
  const upAxis = ext.indexOf(Math.min(...ext));
  const others = [0, 1, 2].filter((k) => k !== upAxis);
  const asym = others.map((k) => {
    const bins = new Float64Array(48);
    for (let i = 0; i < pos.length; i += 3) bins[Math.min(47, Math.floor(((pos[i + k] - min[k]) / (ext[k] || 1)) * 48))]++;
    let d = 0;
    let n = 0;
    for (let b = 0; b < 48; b++) {
      d += Math.abs(bins[b] - bins[47 - b]);
      n += bins[b];
    }
    return d / (n || 1);
  });
  const lenAxis = asym[0] > asym[1] ? others[0] : others[1];
  // End slabs along the length: the tail one is much taller (fin).
  const lo: number[] = [];
  const hi: number[] = [];
  const slab = 0.12 * ext[lenAxis];
  for (let i = 0; i < pos.length; i += 3) {
    const z = pos[i + lenAxis];
    if (z < min[lenAxis] + slab) lo.push(pos[i + upAxis]);
    else if (z > max[lenAxis] - slab) hi.push(pos[i + upAxis]);
  }
  const range = (a: number[]) => percentile(a, 0.995) - percentile(a, 0.005);
  const tailIsLo = range(lo) > range(hi);
  const tail = tailIsLo ? lo : hi;
  const nose = tailIsLo ? hi : lo;
  const mid = percentile(nose, 0.5);
  const upSign = percentile(tail, 0.995) - mid > mid - percentile(tail, 0.005) ? 1 : -1;
  const fwd: V3 = [0, 0, 0];
  const up: V3 = [0, 0, 0];
  fwd[lenAxis] = tailIsLo ? 1 : -1;
  up[upAxis] = upSign;
  return { fwd, up };
}

/** One triangle mesh in the app frame: X left, Y up, Z forward, metres, wheels on y = 0, centred in X and Z. */
export interface MeshIn {
  pos: Float32Array;
  nrm?: Float32Array;
  idx: Uint32Array;
}

export const ZONE = { TAIL: 1, ENGINE: 0.5, FUSELAGE: 0.25, NONE: 0 } as const;

export interface MeshZones {
  /**
   * Zones are constant per triangle, so vertices shared by triangles of different zones are split. `src` gives, for
   * every output vertex, the input vertex it copies; `idx` is the new index list (same triangle order as the input).
   */
  src: Uint32Array;
  idx: Uint32Array;
  /** Paint zone per output vertex (ZONE values). */
  zone: Float32Array;
  /** Per output vertex: [u along the fuselage, 0 tail … 1 nose; h height: fuselage −1 keel … +1 crown, fin 0 base … 1 top]. */
  paint: Float32Array;
  /** 1 for triangles that belong to the landing gear. */
  gearTri: Uint8Array;
}

export interface Analysis {
  meshes: MeshZones[];
  /** Fuselage half-width, half-height, centreline height and crown height, m. */
  radius: number;
  halfH: number;
  axisY: number;
  topY: number;
  length: number;
  span: number;
  height: number;
  /** Triangle counts per zone. */
  counts: { fuselage: number; tail: number; engine: number; gearTris: number; nacelles: number };
}

interface Box {
  min: V3;
  max: V3;
}

/** Classifies every vertex of an aircraft (already in the app frame) into paint zones and finds the landing gear. */
export function analyse(meshes: MeshIn[]): Analysis {
  const all = { min: [Infinity, Infinity, Infinity] as V3, max: [-Infinity, -Infinity, -Infinity] as V3 };
  for (const m of meshes) {
    const b = bounds(m.pos);
    for (let k = 0; k < 3; k++) {
      all.min[k] = Math.min(all.min[k], b.min[k]);
      all.max[k] = Math.max(all.max[k], b.max[k]);
    }
  }
  const length = all.max[2] - all.min[2];
  const span = all.max[0] - all.min[0];
  const height = all.max[1] - all.min[1];
  const z0 = all.min[2];

  // Fuselage cross-section just behind the cockpit, where nothing else is attached.
  // Fuselages are often taller than wide, so width and height are measured separately. The keel is read off to the
  // side of the centreline, clear of the nose gear.
  const xs: number[] = [];
  const ys: number[] = [];
  for (const m of meshes) {
    for (let i = 0; i < m.pos.length; i += 3) {
      const t = (m.pos[i + 2] - z0) / length;
      if (t > 0.78 && t < 0.88) {
        xs.push(Math.abs(m.pos[i]));
        ys.push(m.pos[i + 1]);
      }
    }
  }
  const radius = percentile(xs, 0.99) || span * 0.055;
  const topY = percentile(ys, 0.999) || height * 0.45;
  const low: number[] = [];
  for (const m of meshes) {
    for (let i = 0; i < m.pos.length; i += 3) {
      const t = (m.pos[i + 2] - z0) / length;
      const ax = Math.abs(m.pos[i]);
      if (t > 0.78 && t < 0.88 && ax > 0.25 * radius && ax < 0.6 * radius) low.push(m.pos[i + 1]);
    }
  }
  // Half-height, kept within sane bounds of the half-width in case the section is cluttered.
  const halfH = Math.min(1.35 * radius, Math.max(0.85 * radius, low.length ? (topY - percentile(low, 0.01)) / 2 / 0.985 : radius));
  const axisY = topY - halfH;

  // Connected components (vertices welded by position across meshes): separate parts such as cowls and wheels.
  const key = new Map<string, number>();
  const parent: number[] = [];
  const find = (a: number): number => {
    while (parent[a] !== a) {
      parent[a] = parent[parent[a]];
      a = parent[a];
    }
    return a;
  };
  const ids = meshes.map((m) => {
    const id = new Int32Array(m.pos.length / 3);
    for (let v = 0; v < id.length; v++) {
      const k = `${Math.round(m.pos[v * 3] * 400)},${Math.round(m.pos[v * 3 + 1] * 400)},${Math.round(m.pos[v * 3 + 2] * 400)}`;
      let n = key.get(k);
      if (n === undefined) {
        n = parent.length;
        parent.push(n);
        key.set(k, n);
      }
      id[v] = n;
    }
    for (let t = 0; t < m.idx.length; t += 3) {
      const a = find(id[m.idx[t]]);
      const b = find(id[m.idx[t + 1]]);
      const c = find(id[m.idx[t + 2]]);
      parent[b] = a;
      parent[find(c)] = a;
    }
    return id;
  });
  const boxes = new Map<number, Box>();
  meshes.forEach((m, mi) => {
    for (let v = 0; v < ids[mi].length; v++) {
      const c = find(ids[mi][v]);
      let b = boxes.get(c);
      if (!b) boxes.set(c, (b = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] }));
      for (let k = 0; k < 3; k++) {
        const p = m.pos[v * 3 + k];
        if (p < b.min[k]) b.min[k] = p;
        if (p > b.max[k]) b.max[k] = p;
      }
    }
  });

  // Engine cowls: compact, roughly round parts beside and below the fuselage axis, longer than wide.
  const nacelles: Box[] = [];
  for (const b of boxes.values()) {
    const dx = b.max[0] - b.min[0];
    const dy = b.max[1] - b.min[1];
    const dz = b.max[2] - b.min[2];
    const inner = Math.min(Math.abs(b.min[0]), Math.abs(b.max[0]));
    const oneSide = b.min[0] * b.max[0] > 0;
    const cy = (b.min[1] + b.max[1]) / 2;
    if (oneSide && inner > radius * 1.05 && dy > 0.6 * radius && dy < 1.6 * radius && dx / dy > 0.7 && dx / dy < 1.45 && dz > 0.9 * dy && dz < 3.6 * dy && cy < axisY) nacelles.push(b);
  }
  const grow = (b: Box, f: number): Box => {
    const o: Box = { min: [0, 0, 0], max: [0, 0, 0] };
    for (let k = 0; k < 3; k++) {
      const d = (b.max[k] - b.min[k]) * f;
      o.min[k] = b.min[k] - d;
      o.max[k] = b.max[k] + d;
    }
    return o;
  };
  const within = (b: Box, o: Box) => [0, 1, 2].every((k) => b.min[k] >= o.min[k] && b.max[k] <= o.max[k]);
  const nacelleZones = nacelles.map((b) => grow(b, 0.08));
  const kind = new Map<number, 'engine' | 'gear' | ''>();
  for (const [c, b] of boxes) {
    if (nacelleZones.some((n) => within(b, n))) kind.set(c, 'engine');
    else {
      // Landing gear: parts that reach the ground and stay below the fuselage axis, and are not bulky bodies
      // (an undetected engine); or thin struts that reach the ground from a high wing.
      const dx = b.max[0] - b.min[0];
      const dy = b.max[1] - b.min[1];
      const dz = b.max[2] - b.min[2];
      const ground = b.min[1] < 0.2 * radius;
      const bulky = dx > 0.55 * radius && dy > 0.55 * radius && dz > 1.2 * radius;
      const below = b.max[1] < axisY - 0.1 * radius && dx < 0.12 * span && !bulky;
      const strut = b.max[1] < axisY + radius && dx < 0.5 * radius && dz < 0.9 * radius;
      kind.set(c, ground && (below || strut) ? 'gear' : '');
    }
  }

  // The test above finds the parts that touch the ground (wheels, axles), but the legs, braces and doors above them are
  // often separate parts ending short of the ground, or welded to the belly or wing. Group the parts found into legs
  // (nose gear, left and right main gear) and add what hangs below the belly within each leg's footprint.
  // "Hangs" means upright: legs, braces and open doors are at least about as tall as they are long or wide. Skin under
  // the belly or wing near the wheels (fairings, wheel-well rims, the wing underside) is flat and stays, or it would
  // leave a hole when the gear retracts. So do the engines, whatever hangs below them.
  const belly = axisY - halfH;
  const legs: Box[] = [];
  for (const [c, b] of boxes) {
    if (kind.get(c) !== 'gear') continue;
    const near = legs.find((l) => b.min[0] < l.max[0] + 1 && b.max[0] > l.min[0] - 1 && b.min[2] < l.max[2] + 1 && b.max[2] > l.min[2] - 1);
    if (!near) legs.push({ min: [...b.min] as V3, max: [...b.max] as V3 });
    else
      for (let k = 0; k < 3; k++) {
        near.min[k] = Math.min(near.min[k], b.min[k]);
        near.max[k] = Math.max(near.max[k], b.max[k]);
      }
  }
  // Main gear legs slope sideways up to their hinge under the wing, so a leg reaches further sideways than fore and aft
  // of its wheels.
  const pad = Math.max(0.6, 0.3 * radius);
  const side = Math.max(pad, radius);
  const legZones = legs.map((l) => ({ min: [l.min[0] - side, -Infinity, l.min[2] - pad] as V3, max: [l.max[0] + side, axisY, l.max[2] + pad] as V3 }));
  const inLeg = (x: number, z: number) => legZones.some((l) => x >= l.min[0] && x <= l.max[0] && z >= l.min[2] && z <= l.max[2]);
  // Pieces of a mesh with their own run of indices ("islands"): finer than the parts welded by position above, since
  // many models weld engines, struts and doors to the wing or belly.
  const islands = meshes.map((m) => {
    const par = new Int32Array(m.pos.length / 3).map((_, i) => i);
    const f = (a: number): number => {
      while (par[a] !== a) a = par[a] = par[par[a]];
      return a;
    };
    for (let t = 0; t < m.idx.length; t += 3) {
      const r = f(m.idx[t]);
      par[f(m.idx[t + 1])] = r;
      par[f(m.idx[t + 2])] = r;
    }
    const box = new Map<number, Box>();
    for (let v = 0; v < par.length; v++) {
      const r = f(v);
      let b = box.get(r);
      if (!b) box.set(r, (b = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] }));
      for (let k = 0; k < 3; k++) {
        b.min[k] = Math.min(b.min[k], m.pos[v * 3 + k]);
        b.max[k] = Math.max(b.max[k], m.pos[v * 3 + k]);
      }
    }
    return { of: f, box };
  });
  // Engines: the cowls found above, or any other bulky body beside the fuselage reaching below the belly (a cowl welded
  // to its pylon), with room behind for the exhaust cone.
  const engines: Box[] = [...nacelles];
  const engineLike = (b: Box) => {
    const dx = b.max[0] - b.min[0];
    const dy = b.max[1] - b.min[1];
    const dz = b.max[2] - b.min[2];
    return Math.min(Math.abs(b.min[0]), Math.abs(b.max[0])) > 0.9 * radius && b.min[0] * b.max[0] > 0 && dx > 0.5 * radius && dy > 0.5 * radius && dz > 0.8 * radius && dx < 2 * radius && dy < 2 * radius && b.min[1] < belly + 0.3 * radius;
  };
  for (const [c, b] of boxes) if (kind.get(c) !== 'gear' && engineLike(b)) engines.push(b);
  for (const isl of islands) for (const b of isl.box.values()) if (engineLike(b) && !legs.some((l) => within(b, grow(l, 0.05)))) engines.push(b);
  const engineZones = engines.map((b) => {
    const dz = b.max[2] - b.min[2];
    return { min: [b.min[0] - 0.05 * radius, b.min[1] - 0.05 * radius, b.min[2] - 0.35 * dz] as V3, max: [b.max[0] + 0.05 * radius, b.max[1], b.max[2] + 0.05 * dz] as V3 };
  });
  const inEngine = (x: number, y: number, z: number) => engineZones.some((e) => x >= e.min[0] && x <= e.max[0] && y >= e.min[1] && y <= e.max[1] && z >= e.min[2] && z <= e.max[2]);
  const centreInEngine = (b: Box) => inEngine((b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2, (b.min[2] + b.max[2]) / 2);
  // Upright: about as tall as it is long or wide (legs, braces), or a vertical plate (an open door).
  const upright = (b: Box) => {
    const dy = b.max[1] - b.min[1];
    const flat = [b.max[0] - b.min[0], b.max[2] - b.min[2]];
    return dy >= 0.35 * Math.max(...flat) || (dy >= 0.15 * radius && dy >= 1.5 * Math.min(...flat));
  };
  // Doors reach further fore and aft of their leg than the leg itself.
  const nearLeg = (b: Box) => {
    const x = (b.min[0] + b.max[0]) / 2;
    const z = (b.min[2] + b.max[2]) / 2;
    return legZones.some((l) => x >= l.min[0] && x <= l.max[0] && z >= l.min[2] - radius && z <= l.max[2] + radius);
  };
  const hangs = (b: Box) => b.max[1] <= axisY && b.min[1] < belly - 0.1 * radius && upright(b) && Math.max(b.max[0] - b.min[0], b.max[2] - b.min[2]) < 2.5 * radius && nearLeg(b) && !centreInEngine(b);
  // Small pieces inside a leg's own outline (the top of the leg, side stays, torque links) belong to it even above the
  // belly.
  const legBoxes = legs.map((l) => ({ min: l.min.map((v) => v - 0.3) as V3, max: l.max.map((v) => v + 0.3) as V3 }));
  const inLegBox = (b: Box) => b.max[1] <= axisY && Math.max(b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]) < 0.8 * radius && legBoxes.some((l) => within(b, l)) && !centreInEngine(b);
  const hanging = (b: Box) => hangs(b) || inLegBox(b);
  for (const [c, b] of boxes) if (!kind.get(c) && hanging(b)) kind.set(c, 'gear');
  const islandGear = islands.map(({ of, box }) => {
    const yes = new Set<number>();
    for (const [r, b] of box) if (hanging(b)) yes.add(r);
    return (v: number) => yes.has(of(v));
  });

  // Wingtip level, to tell winglets (near-vertical surfaces rising above it) from the wing itself.
  const tipYs: number[] = [];
  for (const m of meshes) for (let i = 0; i < m.pos.length; i += 3) if (Math.abs(m.pos[i]) > 0.455 * span) tipYs.push(m.pos[i + 1]);
  const tipBase = percentile(tipYs, 0.15);
  const finTop = all.max[1];

  const counts = { fuselage: 0, tail: 0, engine: 0, gearTris: 0, nacelles: nacelles.length };
  const out = meshes.map((m, mi) => {
    const nTri = m.idx.length / 3;
    const gearTri = new Uint8Array(nTri);
    const src: number[] = [];
    const zone: number[] = [];
    const paint: number[] = [];
    const idx = new Uint32Array(m.idx.length);
    const slot = new Map<number, number>();
    for (let t = 0; t < nTri; t++) {
      const i0 = m.idx[t * 3];
      const i1 = m.idx[t * 3 + 1];
      const i2 = m.idx[t * 3 + 2];
      const P = (i: number, k: number) => m.pos[i * 3 + k];
      const cx = (P(i0, 0) + P(i1, 0) + P(i2, 0)) / 3;
      const cy = (P(i0, 1) + P(i1, 1) + P(i2, 1)) / 3;
      const cz = (P(i0, 2) + P(i1, 2) + P(i2, 2)) / 3;
      // Face normal.
      const ax = P(i1, 0) - P(i0, 0);
      const ay = P(i1, 1) - P(i0, 1);
      const az = P(i1, 2) - P(i0, 2);
      const bx = P(i2, 0) - P(i0, 0);
      const by = P(i2, 1) - P(i0, 1);
      const bz = P(i2, 2) - P(i0, 2);
      let nx = ay * bz - az * by;
      let ny = az * bx - ax * bz;
      let nz = ax * by - ay * bx;
      const nl = Math.hypot(nx, ny, nz) || 1;
      nx /= nl;
      ny /= nl;
      nz /= nl;
      const u = (cz - z0) / length;
      const d = Math.hypot(cx, cy - axisY);
      const e = Math.hypot(cx / radius, (cy - axisY) / halfH);
      const kinds = [i0, i1, i2].map((i) => kind.get(find(ids[mi][i])));
      let zn: number = ZONE.NONE;
      // Gear welded into the body mesh itself, within a leg's footprint: triangles below the belly that do not face up or
      // down, and slender upright ones (strut sides) reaching from well below it up into the wing. Skin faces up or
      // down, so the belly, fairings and wing underside stay.
      const yMin = Math.min(P(i0, 1), P(i1, 1), P(i2, 1));
      const yMax = Math.max(P(i0, 1), P(i1, 1), P(i2, 1));
      const e0 = Math.hypot(ax, ay, az);
      const e1 = Math.hypot(bx, by, bz);
      const e2 = Math.hypot(P(i2, 0) - P(i1, 0), P(i2, 1) - P(i1, 1), P(i2, 2) - P(i1, 2));
      const thin = nl / Math.max(e0, e1, e2, 1e-9) < 0.12 * radius;
      const hangs =
        !kinds.includes('engine') &&
        inLeg(cx, cz) &&
        !inEngine(cx, cy, cz) &&
        (islandGear[mi](i0) || (yMax < belly - 0.05 * radius && Math.abs(ny) < 0.7) || (thin && Math.abs(ny) < 0.5 && yMin < belly - 0.15 * radius && cy < belly + 0.5 * radius));
      if (kinds.every((k) => k === 'gear') || hangs) {
        gearTri[t] = 1;
        counts.gearTris++;
      } else if (kinds.every((k) => k === 'engine')) zn = ZONE.ENGINE;
      else if (Math.abs(cx) < 0.45 * radius && cy > axisY + 1.02 * halfH && u < 0.36) zn = ZONE.TAIL;
      else if (e <= 1.07) {
        // Fuselage skin faces outwards from the axis (or along it, at the nose and tail tips); wing and tailplane
        // roots inside the cylinder face up and down instead.
        const radial = d > 1e-6 ? Math.abs((nx * cx + ny * (cy - axisY)) / d) : 1;
        if (radial > 0.4 || (Math.abs(nz) > 0.75 && (u < 0.08 || u > 0.92))) zn = ZONE.FUSELAGE;
      } else if (Math.abs(cx) > 0.455 * span && cy > tipBase + 0.3 && Math.abs(nx) > 0.7) zn = ZONE.TAIL;
      if (zn === ZONE.FUSELAGE) counts.fuselage++;
      else if (zn === ZONE.TAIL) counts.tail++;
      else if (zn === ZONE.ENGINE) counts.engine++;
      const code = zn === ZONE.TAIL ? 3 : zn === ZONE.ENGINE ? 2 : zn === ZONE.FUSELAGE ? 1 : 0;
      [i0, i1, i2].forEach((i, c) => {
        const key2 = i * 4 + code;
        let o = slot.get(key2);
        if (o === undefined) {
          o = src.length;
          slot.set(key2, o);
          src.push(i);
          zone.push(zn);
          const y = P(i, 1);
          const uu = Math.min(1, Math.max(0, (P(i, 2) - z0) / length));
          let h = 0;
          if (zn === ZONE.TAIL && Math.abs(P(i, 0)) < radius) h = (y - topY) / Math.max(finTop - topY, 0.1);
          // Height relative to the fuselage axis of the constant section. The drooped nose and the upswept tail are
          // deliberately not followed: a belly colour then ends in a clean waterline, as on real aircraft.
          else if (zn === ZONE.FUSELAGE) h = (y - axisY) / halfH;
          paint.push(uu, Math.min(1, Math.max(zn === ZONE.TAIL ? 0 : -1, h)));
        }
        idx[t * 3 + c] = o;
      });
    }
    return { src: Uint32Array.from(src), idx, zone: Float32Array.from(zone), paint: Float32Array.from(paint), gearTri };
  });
  return { meshes: out, radius, halfH, axisY, topY, length, span, height, counts };
}
