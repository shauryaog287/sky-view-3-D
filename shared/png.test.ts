import { describe, expect, it } from 'vitest';
import { decodePng } from './png';

function chunk(type: string, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + body.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, body.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(body, 8);
  return out; // CRC left zero: the decoder does not check it
}

async function deflate(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new CompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Encode raw pixels with the given filter on each row (the filters are what a decoder can get wrong). */
async function png(width: number, height: number, bpp: 3 | 4, px: Uint8Array, filters: number[]): Promise<Uint8Array> {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const f = filters[y % filters.length];
    raw[y * (stride + 1)] = f;
    for (let x = 0; x < stride; x++) {
      const cur = px[y * stride + x];
      const a = x >= bpp ? px[y * stride + x - bpp] : 0;
      const b = y > 0 ? px[(y - 1) * stride + x] : 0;
      const c = x >= bpp && y > 0 ? px[(y - 1) * stride + x - bpp] : 0;
      const p0 = a + b - c;
      const paeth = Math.abs(p0 - a) <= Math.abs(p0 - b) && Math.abs(p0 - a) <= Math.abs(p0 - c) ? a : Math.abs(p0 - b) <= Math.abs(p0 - c) ? b : c;
      const pred = [0, a, b, (a + b) >> 1, paeth][f];
      raw[y * (stride + 1) + 1 + x] = (cur - pred) & 255;
    }
  }
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = bpp === 4 ? 6 : 2;
  const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', await deflate(raw)), chunk('IEND', new Uint8Array())];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

describe('decodePng', () => {
  it('gives back the exact stored bytes through every row filter', async () => {
    const w = 7;
    const h = 10;
    const px = new Uint8Array(w * h * 3).map((_, i) => (i * 37 + (i >> 3) * 101) & 255);
    const out = await decodePng(await png(w, h, 3, px, [0, 1, 2, 3, 4]));
    expect(out.width).toBe(w);
    expect(out.height).toBe(h);
    for (let i = 0; i < w * h; i++) {
      expect([...out.rgba.subarray(i * 4, i * 4 + 4)]).toEqual([px[i * 3], px[i * 3 + 1], px[i * 3 + 2], 255]);
    }
  });
  it('reads RGBA too', async () => {
    const px = new Uint8Array(4 * 3 * 4).map((_, i) => (i * 53) & 255);
    expect([...(await decodePng(await png(4, 3, 4, px, [4, 3, 1]))).rgba]).toEqual([...px]);
  });
  it('rejects what it cannot decode', async () => {
    await expect(decodePng(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]))).rejects.toThrow('not a PNG');
  });
});
