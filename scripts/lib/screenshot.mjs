// One screenshot of a local page, for the asset generators. It uses Chromium's headless shell, the classic headless
// browser whose `--screenshot` captures exactly the window it is given, and runs it guarded (guarded-browser.mjs: its
// own home and profile, a mock Keychain, ended with this process). The page gets `wait` ms of virtual time, so a
// scripted drawing finishes before the capture.
//
//   node scripts/lib/screenshot.mjs <url> <output.png> <width> <height> [--scale N] [--transparent] [--wait MS]
import {existsSync, readdirSync, rmSync} from 'node:fs';
import {homedir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {launchGuardedBrowser} from './guarded-browser.mjs';

const BINARY = 'chrome-headless-shell-mac-arm64/chrome-headless-shell';

/** AUX_HEADLESS_SHELL, or Playwright's newest headless shell (`npx playwright install chromium-headless-shell`). */
export function findHeadlessShell() {
  if (process.env.AUX_HEADLESS_SHELL) return process.env.AUX_HEADLESS_SHELL;
  const cache = path.join(homedir(), 'Library/Caches/ms-playwright');
  if (!existsSync(cache)) return undefined;
  return readdirSync(cache).filter(name => /^chromium_headless_shell-\d+$/.test(name))
    .sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]))
    .map(build => path.join(cache, build, BINARY)).find(existsSync);
}

/** Writes `output`, a `width` × `height` CSS-pixel screenshot of `url` at `scale`. */
export async function screenshot({url, output, width, height, scale = 1, transparent = false, wait = 60000}) {
  const shell = findHeadlessShell();
  if (!shell) throw Error('No headless shell: set AUX_HEADLESS_SHELL or run `npx playwright install chromium-headless-shell`.');
  output = path.resolve(output);
  rmSync(output, {force: true});
  const {child} = launchGuardedBrowser(shell, [
    '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check', '--allow-file-access-from-files',
    `--force-device-scale-factor=${scale}`, `--window-size=${width},${height}`, `--virtual-time-budget=${wait}`,
    ...(transparent ? ['--default-background-color=00000000'] : []), `--screenshot=${output}`, url,
  ], {prefix: 'aux-screenshot-'});
  const code = await new Promise(resolve => child.once('exit', resolve));
  if (code !== 0 || !existsSync(output)) throw Error(`The headless shell could not capture ${url} (exit ${code})`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [url, output, width, height, ...rest] = process.argv.slice(2);
  if (!height) throw Error('usage: screenshot.mjs <url> <output.png> <width> <height> [--scale N] [--transparent] [--wait MS]');
  const option = name => rest.includes(name) ? Number(rest[rest.indexOf(name) + 1]) : undefined;
  await screenshot({url, output, width: Number(width), height: Number(height), scale: option('--scale'),
    transparent: rest.includes('--transparent'), wait: option('--wait')});
}
