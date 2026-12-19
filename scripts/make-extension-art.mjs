#!/usr/bin/env node
// Renders Aux's own pictures from assets/extension-art/scenes.html. The Settings pictures are halftones: each
// scene is drawn in grey, screenshotted at twice its size, and turned into an SVG of dots on a square grid, the
// darker a cell the bigger its dot. The dots are one shape, so the page paints them in the theme's colour (a
// mask). The other scenes are plain screenshots. Onboarding has no pictures: a step is its words and its real
// controls. Needs Chrome for Testing (scripts/lib/screenshot.mjs) and `cwebp` for the WebP scene.
//
//   node scripts/make-extension-art.mjs [scene …]   every scene, or only the ones named
import {execFileSync} from 'node:child_process';
import {copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {inflateSync} from 'node:zlib';
import {repoRoot} from './lib/repo-root.mjs';
import {screenshot} from './lib/screenshot.mjs';

const ART = path.join(repoRoot, 'assets/extension-art');
// The halftones' grid, in the tile's own pixels (288 × 164): `pitch` between dot centres, a full dot's radius as a
// share of the pitch (over half, so the darkest cells run together), the smallest dot drawn, the contrast, the grey
// below which a cell stays empty, and the curve from grey to radius (under 1 lets faint greys taper, not stop dead).
const DOTS = {pitch: 2.6, dot: 0.6, min: 0.12, contrast: 1, floor: 0.03, curve: 0.75};
// [scene, width, height, format, clear]. `svg` scenes are halftones; `clear` scenes have a transparent background.
export const SCENES = [['channels', 288, 164, 'svg'], ['developers', 288, 164, 'svg'], ['mini-popup', 288, 164, 'svg'], ['lasso', 288, 164, 'svg'],
  ['fingerprint', 300, 300, 'webp', true]];
const only = process.argv.slice(2);

/** An 8-bit, non-interlaced RGB or RGBA PNG (what Chrome writes) as {width, height, grey}: one 0-1 luminance per pixel. */
function readPng(file) {
  const data = readFileSync(file);
  let at = 8, width = 0, height = 0, type = 0;
  const idat = [];
  while (at < data.length) {
    const length = data.readUInt32BE(at), kind = data.toString('latin1', at + 4, at + 8), body = data.subarray(at + 8, at + 8 + length);
    if (kind === 'IHDR') {
      width = body.readUInt32BE(0), height = body.readUInt32BE(4), type = body[9];
      if (body[8] !== 8 || body[12] !== 0 || (type !== 2 && type !== 6)) throw new Error(`${file}: not an 8-bit RGB(A) PNG`);
    } else if (kind === 'IDAT') idat.push(body);
    at += 12 + length;
  }
  const bpp = type === 6 ? 4 : 3, stride = width * bpp, raw = inflateSync(Buffer.concat(idat)), pixels = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)], line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)), row = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? pixels[row + x - bpp] : 0, b = y ? pixels[row - stride + x] : 0, c = x >= bpp && y ? pixels[row - stride + x - bpp] : 0;
      const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
      const guess = [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][filter];
      pixels[row + x] = (line[x] + guess) & 255;
    }
  }
  const grey = new Float32Array(width * height);
  for (let i = 0; i < grey.length; i++) grey[i] = (0.2126 * pixels[i * bpp] + 0.7152 * pixels[i * bpp + 1] + 0.0722 * pixels[i * bpp + 2]) / 255;
  return {width, height, grey};
}

/** The halftone of `png` as an SVG `width` × `height`, a dot per grid cell dark enough to have one. Each dot is a round cap
 * on a zero-length line, and the dots of one size (to a twentieth of a pixel) share a path, each a short move from the last. */
function halftone(png, width, height, {pitch, dot, min, contrast, floor, curve}) {
  const {width: w, height: h, grey} = readPng(png), scale = w / width;
  const columns = Math.floor(width / pitch), rows = Math.floor(height / pitch);
  const left = (width - columns * pitch) / 2, top = (height - rows * pitch) / 2;
  // Numbers as short as SVG allows: one decimal (the grid's own), no leading zero, no space before a minus.
  const n = value => String(+value.toFixed(1)).replace(/^(-?)0\./, '$1.');
  const sizes = new Map();
  for (let row = 0; row < rows; row++)
    for (let column = 0; column < columns; column++) {
      const x0 = Math.round((left + column * pitch) * scale), y0 = Math.round((top + row * pitch) * scale), size = Math.round(pitch * scale);
      let sum = 0;
      for (let y = y0; y < y0 + size; y++) for (let x = x0; x < x0 + size; x++) sum += grey[Math.min(y, h - 1) * w + Math.min(x, w - 1)];
      const dark = Math.min(1, Math.max(0, 0.5 + (1 - sum / (size * size) - 0.5) * contrast));
      const r = Math.max(0, (dark - floor) / (1 - floor)) ** curve * pitch * dot;
      if (r < min) continue;
      const across = String(+(Math.round(r * 20) / 10).toFixed(2));
      if (!sizes.has(across)) sizes.set(across, []);
      sizes.get(across).push([left + (column + 0.5) * pitch, top + (row + 0.5) * pitch]);
    }
  const paths = [...sizes].map(([across, dots]) => {
    const d = dots.map(([x, y], i) => (i ? `m${n(x - dots[i - 1][0])} ${n(y - dots[i - 1][1])}` : `M${n(x)} ${n(y)}`) + 'h0').join('').replace(/ -/g, '-');
    return `<path stroke-width="${across.replace(/^0\./, '.')}" d="${d}"/>`;
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}"><g fill="none" stroke="#000" stroke-linecap="round">${paths.join('')}</g></svg>\n`;
}

const work = mkdtempSync(path.join(tmpdir(), 'aux-art-'));
try {
  for (const [scene, width, height, format = 'webp', clear = false] of SCENES.filter(([scene]) => !only.length || only.includes(scene))) {
    const png = path.join(work, `${scene}.png`), isDots = format === 'svg';
    await screenshot({url: `${pathToFileURL(path.join(ART, 'scenes.html'))}#${scene}`, output: png,
      width: isDots ? width * 4 : width, height: isDots ? height * 4 : height, transparent: clear, wait: 2000});
    const out = path.join(ART, `${scene}.${format}`);
    if (isDots) writeFileSync(out, halftone(png, width, height, DOTS));
    else execFileSync('cwebp', ['-quiet', '-q', '90', '-exact', png, '-o', out]);
    if (process.env.AUX_ART_KEEP) copyFileSync(png, path.join(process.env.AUX_ART_KEEP, `${scene}-source.png`));
    console.log(`assets/extension-art/${scene}.${format}`);
  }
} finally {
  rmSync(work, {recursive: true, force: true});
}
