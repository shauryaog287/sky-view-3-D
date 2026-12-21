/**
 * The noise the 3D clouds are carved from: a cube of N³ texels that tiles seamlessly in every direction, so the
 * shader can repeat it across the sky. Each texel holds four channels (RGBA, 0..255):
 *  - R: the cloud body: soft gradient noise puffed up by cellular noise ("Perlin-Worley"), with large cellular heaps
 *    cut into it;
 *  - G, B, A: inverted cellular (Worley) noise at three frequencies, used to erode the edges into cauliflower lumps
 *    and wisps (sampled at a higher rate).
 * Every channel is stretched to 0..1 evenly, so a threshold at 1 − c leaves a share c of the volume as cloud.
 * Generated on the device (about a quarter of a second for 64³), a slice at a time so the page stays responsive.
 */

/** Integer hash to [0, 1). */
function hash3(x: number, y: number, z: number, seed: number): number {
  let h = Math.imul(x, 0x8da6b343) ^ Math.imul(y, 0xd8163841) ^ Math.imul(z, 0xcb1ab31f) ^ Math.imul(seed, 0x165667b1);
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39);
  h ^= h >>> 15;
  return (h >>> 0) / 4294967296;
}

const mod = (a: number, n: number) => ((a % n) + n) % n;

/** Tiling cellular noise with `cells` cells per side: one random point per cell, 1 − distance to the nearest. */
class Worley {
  private readonly pts: Float32Array;

  constructor(
    private readonly cells: number,
    seed: number,
  ) {
    this.pts = new Float32Array(cells * cells * cells * 3);
    for (let z = 0; z < cells; z++)
      for (let y = 0; y < cells; y++)
        for (let x = 0; x < cells; x++) {
          const i = ((z * cells + y) * cells + x) * 3;
          this.pts[i] = hash3(x, y, z, seed);
          this.pts[i + 1] = hash3(x, y, z, seed + 101);
          this.pts[i + 2] = hash3(x, y, z, seed + 202);
        }
  }

  /** p in [0, 1)³. */
  sample(px: number, py: number, pz: number): number {
    const c = this.cells;
    const x = px * c;
    const y = py * c;
    const z = pz * c;
    const cx = Math.floor(x);
    const cy = Math.floor(y);
    const cz = Math.floor(z);
    let best = 9;
    for (let dz = -1; dz <= 1; dz++)
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++) {
          const ix = cx + dx;
          const iy = cy + dy;
          const iz = cz + dz;
          const i = ((mod(iz, c) * c + mod(iy, c)) * c + mod(ix, c)) * 3;
          const ox = ix + this.pts[i] - x;
          const oy = iy + this.pts[i + 1] - y;
          const oz = iz + this.pts[i + 2] - z;
          const d = ox * ox + oy * oy + oz * oz;
          if (d < best) best = d;
        }
    return Math.max(0, 1 - Math.sqrt(best));
  }
}

/** Tiling gradient (Perlin) noise with `period` lattice cells per side; about −1..1. */
class Perlin {
  private readonly grads: Float32Array;

  constructor(
    private readonly period: number,
    seed: number,
  ) {
    const n = period ** 3;
    this.grads = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      // Uniform direction on the sphere.
      const u = hash3(i, 7, 13, seed) * 2 - 1;
      const a = hash3(i, 29, 3, seed) * Math.PI * 2;
      const s = Math.sqrt(1 - u * u);
      this.grads[i * 3] = s * Math.cos(a);
      this.grads[i * 3 + 1] = s * Math.sin(a);
      this.grads[i * 3 + 2] = u;
    }
  }

  private dot(ix: number, iy: number, iz: number, fx: number, fy: number, fz: number) {
    const p = this.period;
    const i = ((mod(iz, p) * p + mod(iy, p)) * p + mod(ix, p)) * 3;
    return this.grads[i] * fx + this.grads[i + 1] * fy + this.grads[i + 2] * fz;
  }

  sample(px: number, py: number, pz: number): number {
    const x = px * this.period;
    const y = py * this.period;
    const z = pz * this.period;
    const x0 = Math.floor(x);
    const y0 = Math.floor(y);
    const z0 = Math.floor(z);
    const fx = x - x0;
    const fy = y - y0;
    const fz = z - z0;
    const fade = (t: number) => t * t * t * (t * (t * 6 - 15) + 10);
    const u = fade(fx);
    const v = fade(fy);
    const w = fade(fz);
    const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
    const x00 = lerp(this.dot(x0, y0, z0, fx, fy, fz), this.dot(x0 + 1, y0, z0, fx - 1, fy, fz), u);
    const x10 = lerp(this.dot(x0, y0 + 1, z0, fx, fy - 1, fz), this.dot(x0 + 1, y0 + 1, z0, fx - 1, fy - 1, fz), u);
    const x01 = lerp(this.dot(x0, y0, z0 + 1, fx, fy, fz - 1), this.dot(x0 + 1, y0, z0 + 1, fx - 1, fy, fz - 1), u);
    const x11 = lerp(this.dot(x0, y0 + 1, z0 + 1, fx, fy - 1, fz - 1), this.dot(x0 + 1, y0 + 1, z0 + 1, fx - 1, fy - 1, fz - 1), u);
    return lerp(lerp(x00, x10, v), lerp(x01, x11, v), w) * 1.6;
  }
}

const clamp01 = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x);

/**
 * Build the cloud noise cube. `yieldEvery` slices, the generator waits for the next task (pass 0 in tests to run in
 * one go). Returns RGBA bytes, x fastest, then y, then z.
 */
export async function cloudNoiseVolume(size = 64, seed = 1, yieldEvery = 1): Promise<Uint8Array> {
  const perlin = [4, 8, 16].map((p, i) => new Perlin(p, seed + i));
  const worley = [4, 8, 16, 32, 64].map((c, i) => new Worley(c, seed + 10 + i));
  // The three cellular octave sums share their levels: compute each level once per texel.
  const w = new Float32Array(5);
  const fbm = (from: number) => w[from] * 0.625 + w[from + 1] * 0.25 + w[from + 2] * 0.125;
  const out = new Uint8Array(size * size * size * 4);
  const raw = new Float32Array(size * size * size * 4);
  for (let iz = 0; iz < size; iz++) {
    const z = (iz + 0.5) / size;
    for (let iy = 0; iy < size; iy++) {
      const y = (iy + 0.5) / size;
      for (let ix = 0; ix < size; ix++) {
        const x = (ix + 0.5) / size;
        const p = perlin[0].sample(x, y, z) * 0.6 + perlin[1].sample(x, y, z) * 0.28 + perlin[2].sample(x, y, z) * 0.12;
        const pn = clamp01(p * 0.5 + 0.5);
        for (let k = 0; k < 5; k++) w[k] = worley[k].sample(x, y, z);
        const w0 = fbm(0);
        // Perlin dilated by Worley: rounded billows with soft gradients between them.
        const pw = clamp01(w0 + pn * (1 - w0) - 0.25) / 0.75;
        // Cloud body: the billows with the low cellular octaves cut into them.
        const base = (pw - (w0 - 1)) / (2 - w0);
        const i = (iz * size + iy) * size + ix;
        raw[i * 4] = base;
        raw[i * 4 + 1] = w0;
        raw[i * 4 + 2] = fbm(1);
        raw[i * 4 + 3] = fbm(2);
      }
    }
    if (yieldEvery > 0 && iz % yieldEvery === yieldEvery - 1) await new Promise((r) => setTimeout(r, 0));
  }
  // Each channel bunches up in a narrow band (the body sits between about 0.67 and 0.87). Stretch it to the full
  // range so that the share of noise above a threshold is the cover the weather report asks for.
  for (let c = 0; c < 4; c++) {
    if (yieldEvery > 0) await new Promise((r) => setTimeout(r, 0));
    const vals = new Float32Array(size ** 3);
    for (let i = 0; i < vals.length; i++) vals[i] = raw[i * 4 + c];
    vals.sort();
    const lo = vals[Math.floor(vals.length * 0.01)];
    const hi = vals[Math.floor(vals.length * 0.99)];
    for (let i = 0; i < vals.length; i++) out[i * 4 + c] = Math.round(clamp01((raw[i * 4 + c] - lo) / (hi - lo)) * 255);
  }
  return out;
}
