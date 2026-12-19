import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {repoRoot} from './repo-root.mjs';

const tree = path.join(repoRoot, 'chromium/tree');
let manifest;

/** One of Aux's own Chromium sources as chromium/tree adds it: the overlay file, checked against the manifest's digest
 * as chromium/replay.py checks it. A file the delta patches rather than adds has no single source here. */
export function chromiumTreeSource(file) {
  manifest ??= JSON.parse(readFileSync(path.join(tree, 'manifest.json'), 'utf8'));
  const digest = manifest.files[file];
  if (!digest || file in manifest.patches) throw new Error(`${file} is not an added file of chromium/tree`);
  const data = readFileSync(path.join(tree, 'overlay', file));
  if (createHash('sha256').update(data).digest('hex') !== digest) throw new Error(`chromium/tree/overlay/${file} differs from the manifest`);
  return data;
}
