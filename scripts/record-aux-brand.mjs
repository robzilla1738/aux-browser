// Records assets/brand/inventory.json: the arch mark, every file derived from it with its digest and size, and
// where the build uses them. Run after any generator that changes assets/brand (assets/brand/README.md).
import { createHash } from 'node:crypto';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readAuxMark } from './lib/aux-mark.mjs';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const files = [];
async function collect(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) await collect(path);
    else if (/\.(png|svg|icns)$/.test(entry.name)) files.push(path);
  }
}
await collect(join(root, 'assets/brand'));
const outputs = [];
for (const path of files.sort()) {
  const bytes = await readFile(path);
  outputs.push({ path: relative(root, path), sha256: hash(bytes), ...(path.endsWith('.png') ? { size: [bytes.readUInt32BE(16), bytes.readUInt32BE(20)] } : {}) });
}
const mark = await readAuxMark();
await writeFile(join(root, 'assets/brand/inventory.json'), JSON.stringify({
  version: 1,
  source: { path: 'assets/brand/arch-mark.svg', sha256: hash(Buffer.from(mark.svg)), viewBox: '0 0 1024 1024', pathCount: 2, groupTransform: mark.transform, clipSize: [mark.clipWidth, mark.clipHeight] },
  outputs,
  consumers: [
    { path: 'scripts/lib/aux-mark.mjs', method: 'Both paths, the exact group and clip, and the 1024 viewBox for page and extension marks' },
    { path: 'scripts/mac/assemble.py', method: 'Aux.icns for helper apps; aux-icon-1024.png for sized app icons' },
    { path: 'apps/computer-use-helper/build.sh', method: 'Aux.icns and the 16px/32px MenuBarIcon template images' },
    { path: 'apps/computer-use-helper/Sources/AuxComputerUse/AuxCursorMark.swift', method: 'The inner cursor path, written by scripts/make-cursor-mark.mjs' },
    { path: 'chromium/tree', method: 'App icon, Dock variants and product logos, written by scripts/make-app-icons.py and scripts/prepare-product-logos.py' },
  ],
  shapePolicy: 'No crop, contour fitting or reshaping; the full SVG canvas is kept; white, dark, currentColor and dark icon canvas variants only',
}, null, 2) + '\n');
console.log(`Recorded ${outputs.length} brand files`);
