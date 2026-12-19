import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {join, resolve} from 'node:path';

// The dedicated Chromium checkout scripts/mac/build.py builds in (its --chromium), named by AUX_CHROMIUM_SRC.
export const chromiumSrc = process.env.AUX_CHROMIUM_SRC ? resolve(process.env.AUX_CHROMIUM_SRC) : undefined;

const DEVTOOLS = 'third_party/devtools-frontend/src/';
const pins = JSON.parse(readFileSync(new URL('../../chromium/base.json', import.meta.url), 'utf8'));

/** Upstream bytes of a Chromium file at the pinned revision (chromium/base.json), whatever Aux's delta changed in the
 * checkout's working tree. DevTools files come from their own repository at its pin. */
export function upstreamChromiumFile(relative, src = chromiumSrc) {
  if (!src) throw Error('Set AUX_CHROMIUM_SRC to the dedicated Chromium src that scripts/mac/build.py builds in.');
  const devtools = relative.startsWith(DEVTOOLS);
  const [repository, revision, path] = devtools ? [join(src, DEVTOOLS), pins.devtools, relative.slice(DEVTOOLS.length)] : [src, pins.base, relative];
  return execFileSync('git', ['--no-optional-locks', '-C', repository, 'show', `${revision}:${path}`], {encoding: 'utf8', maxBuffer: 1 << 28});
}
