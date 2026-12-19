// What the perf harnesses measure: a daemon build and an extension build, from this checkout (apps/daemon/dist, or the
// pages built fresh) or from an output folder of scripts/mac/build.py (its web/daemon, and the extension in its Aux.app).
import {createHash} from 'node:crypto';
import {existsSync, readFileSync} from 'node:fs';
import {homedir} from 'node:os';
import path from 'node:path';
import {readBuildOutput} from '../lib/aux-user-launch.mjs';
import {repoRoot} from '../lib/repo-root.mjs';

/** apps/daemon's build in this checkout (node apps/daemon/build.mjs). */
export const CHECKOUT_DIST = path.join(repoRoot, 'apps/daemon/dist');
const EXTENSION = 'Contents/Resources/aux/apps/extension/dist';

/** A build output's daemon build and assembled extension, read through its receipt. */
export async function buildOutput(folder) {
  const {folder: out, app} = await readBuildOutput(folder, {home: homedir()});
  return {dist: path.join(out, 'web/daemon'), extension: path.join(app, EXTENSION)};
}

/** The daemon build's entry module; throws when the folder holds no daemon build. */
export function daemonEntry(dist) {
  const record = path.join(dist, 'bundle.json');
  if (!existsSync(record)) throw new Error(`${dist} holds no daemon build: node apps/daemon/build.mjs, or name a build output`);
  return path.join(dist, JSON.parse(readFileSync(record, 'utf8')).entry);
}

/** The ID Chromium gives an unpacked extension whose manifest has `key` (base64 SPKI). */
export const extensionIdOf = key => createHash('sha256').update(Buffer.from(key, 'base64')).digest('hex').slice(0, 32)
  .replace(/[0-9a-f]/g, digit => String.fromCharCode(97 + parseInt(digit, 16)));

/** The extension folder's ID, from its manifest's key. */
export function extensionId(folder) {
  const {key} = JSON.parse(readFileSync(path.join(folder, 'manifest.json'), 'utf8'));
  if (typeof key !== 'string') throw new Error(`${folder}/manifest.json has no key, so its ID would change with its folder`);
  return extensionIdOf(key);
}
