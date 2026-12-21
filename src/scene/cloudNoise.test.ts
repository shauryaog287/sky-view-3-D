import { describe, expect, it } from 'vitest';
import { cloudNoiseVolume } from './cloudNoise';

describe('cloud noise', () => {
  it('tiles seamlessly, so no seams show where the texture repeats across the sky', async () => {
    const n = 16;
    const v = await cloudNoiseVolume(n, 3, 0);
    const at = (x: number, y: number, z: number, c: number) => v[((z * n + y) * n + x) * 4 + c];
    // The step from the last texel back to the first must be no bigger than steps inside the cube.
    for (let c = 0; c < 4; c++) {
      let inside = 0;
      let across = 0;
      for (let z = 0; z < n; z++)
        for (let y = 0; y < n; y++) {
          inside += Math.abs(at(1, y, z, c) - at(0, y, z, c));
          across += Math.abs(at(0, y, z, c) - at(n - 1, y, z, c));
        }
      expect(across).toBeLessThan(inside * 1.8);
    }
  });

  it('uses the whole range in every channel', async () => {
    const n = 16;
    const v = await cloudNoiseVolume(n, 3, 0);
    for (let c = 0; c < 4; c++) {
      let lo = 255;
      let hi = 0;
      for (let i = c; i < v.length; i += 4) {
        lo = Math.min(lo, v[i]);
        hi = Math.max(hi, v[i]);
      }
      expect(hi - lo).toBeGreaterThan(120);
    }
  });

  it('never shows the same clouds twice', async () => {
    const n = 32;
    const v = await cloudNoiseVolume(n, 7, 0);
    // The cloud body at a point of the noise (in tiles), between the texels like the graphics card reads it.
    const at = (x: number, y: number, z: number) => {
      const p = [x, y, z].map((c) => (c - Math.floor(c)) * n);
      const i = p.map(Math.floor);
      let sum = 0;
      for (let k = 0; k < 8; k++) {
        const o = [k & 1, (k >> 1) & 1, k >> 2];
        const w = o.reduce((m, b, d) => m * (b ? p[d] - i[d] : 1 - p[d] + i[d]), 1);
        sum += w * v[(((((i[2] + o[2]) % n) * n + ((i[1] + o[1]) % n)) * n + ((i[0] + o[0]) % n)) * 4)];
      }
      return sum;
    };
    // The shader's rnd(), wander() and bent().
    const rnd = (x: number, y: number) => {
      let a = Math.imul(Math.imul(x, 1597334677) ^ Math.imul(y, 3812015801), 1597334677);
      a ^= a >>> 15;
      return [1597334677, 3812015801, 2798796415].map((k) => (Math.imul(a, k) >>> 0) / 4294967295);
    };
    const wander = (x: number, y: number) => {
      const [i, j] = [Math.floor(x), Math.floor(y)];
      const [fx, fy] = [x - i, y - j].map((t) => t * t * (3 - 2 * t));
      const [a, b, c, d] = [rnd(i, j), rnd(i + 1, j), rnd(i, j + 1), rnd(i + 1, j + 1)];
      return [0, 1, 2].map((k) => (a[k] * (1 - fx) + b[k] * fx) * (1 - fy) + (c[k] * (1 - fx) + d[k] * fx) * fy);
    };
    const cloud = (x: number, y: number) => {
      const mx = 0.8 * x - 0.6 * y;
      const my = 0.6 * x + 0.8 * y;
      const w = wander(mx * 0.33, my * 0.33);
      return at(x + w[0] + 0.28 * Math.sin(my * 0.83), y + w[1] + 0.28 * Math.sin(mx * 0.71 + 1.7), 0.3 + 0.8 * w[2]);
    };
    const patch = (tx: number, ty: number, f: (x: number, y: number) => number) =>
      Array.from({ length: 256 }, (_, i) => f(tx + (i % 16) / 16, ty + (i >> 4) / 16));
    const alike = (a: number[], b: number[]) => {
      const mean = (l: number[]) => l.reduce((p, c) => p + c, 0) / l.length;
      const [ma, mb] = [mean(a), mean(b)];
      let [ab, aa, bb] = [0, 0, 0];
      a.forEach((_, i) => {
        ab += (a[i] - ma) * (b[i] - mb);
        aa += (a[i] - ma) ** 2;
        bb += (b[i] - mb) ** 2;
      });
      return ab / Math.sqrt(aa * bb);
    };
    // Cut level, the next tile along is the very same clouds; as the shader cuts it, no tile nearby looks like it.
    const level = (x: number, y: number) => at(x, y, 0.3);
    expect(alike(patch(0, 0, level), patch(1, 0, level))).toBeGreaterThan(0.99);
    const first = patch(0, 0, cloud);
    let most = 0;
    for (let ty = -5; ty <= 5; ty++)
      for (let tx = -5; tx <= 5; tx++) if (tx || ty) most = Math.max(most, alike(first, patch(tx, ty, cloud)));
    expect(most).toBeLessThan(0.6);
  });
});
