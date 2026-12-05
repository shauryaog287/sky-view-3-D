/**
 * Build public/stars.json from the Yale Bright Star Catalogue, 5th revised edition (Hoffleit & Warren 1991, public
 * domain, distributed by CDS as V/50). Download catalog.gz from https://cdsarc.cds.unistra.fr/ftp/V/50/ into
 * .cache/stars/ first, then:  npm run data:stars [-- path/to/catalog.gz]
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { dirname, resolve } from 'node:path';
import { parseBsc5Line, type Star } from '../shared/stars';

const src = resolve(process.argv[2] ?? '.cache/stars/catalog.gz');
const raw = readFileSync(src);
const text = (src.endsWith('.gz') ? gunzipSync(raw) : raw).toString('latin1');
const stars: Star[] = [];
for (const line of text.split(/\r?\n/)) {
  const s = parseBsc5Line(line);
  if (s && s[2] <= 6.6) stars.push(s);
}
// Brightest first, so a renderer can stop early.
stars.sort((a, b) => a[2] - b[2]);
const out = resolve('public/stars.json');
mkdirSync(dirname(out), { recursive: true });
writeFileSync(
  out,
  JSON.stringify({
    source: 'Yale Bright Star Catalogue, 5th rev. ed. (Hoffleit & Warren 1991), via CDS (V/50)',
    fields: ['ra', 'dec', 'vmag', 'bv'],
    stars,
  }),
);
console.log(`${stars.length} stars → ${out} (brightest ${stars[0]?.join(' ')})`);
