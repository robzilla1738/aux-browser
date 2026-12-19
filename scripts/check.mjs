import {mkdtempDisposableSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {writeNotices} from '../apps/agent-extension/build/notices.mjs';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {findChrome} from '../apps/agent-extension/build/headless-chrome.mjs';
import {chromiumSrc} from './lib/aux-chromium.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const daemon = 'apps/daemon';
const extension = 'apps/agent-extension';
const command = process.argv[2];
if (!['setup', 'build', 'test', 'ci'].includes(command)) throw Error('Expected setup, build, test or ci');
if (Number(process.versions.node.split('.')[0]) < 26) throw Error('Use Node 26 or newer');

function run(where, binary, ...args) {
  console.log('\n[' + where + '] ' + binary + ' ' + args.join(' '));
  execFileSync(binary, args, {cwd: root + where, stdio: 'inherit'});
}

function buildExtension() {
  using temp = mkdtempDisposableSync(path.join(tmpdir(), 'aux-notices-'));
  const trace = path.join(temp.path, 'inputs.jsonl');
  const cwd = root + extension;
  execFileSync('pnpm', ['run', 'build'], {cwd, stdio: 'inherit', env: {...process.env, AUX_NOTICE_TRACE: trace}});
  writeNotices(trace, path.resolve(cwd, process.env.AUX_EXTENSION_BUILD_DIR || 'dist'), path.join(root, 'out/extension-notices'));
}

if (command === 'setup') {
  for (const where of ['.', daemon, extension]) {
    run(where, 'pnpm', 'install', '--frozen-lockfile', '--ignore-scripts', ...process.argv.slice(3));
  }
} else {
  run(daemon, process.execPath, 'scripts/generate.mjs', '--check');
  run(daemon, 'pnpm', 'run', 'build');
  buildExtension();
  if (command === 'test' || command === 'ci') {
    if (command === 'ci' && !findChrome()) throw Error('Set AUX_TEST_CHROME for the browser checks');
    const test = (where, ...files) => run(where, process.execPath, '--test', '--test-concurrency=3',
      '--test-timeout=180000', ...files);
    // The daemon's own script names its test files, so `pnpm test` there runs what this does.
    run(daemon, 'pnpm', 'run', 'test:built');
    test(extension);
    test('.', 'vendor/aux-daemon/*.test.mjs');
    test('.', 'apps/remote-cli/*.test.mjs');
    test('.', 'apps/daemon/native/owner/test/*.test.mjs');
    test('.', 'scripts/release/*.test.mjs');
    test('.', 'scripts/lib/*.test.mjs', 'scripts/lib/__tests__/*.test.mjs');
    test('.', 'scripts/strings/*.test.mjs');
    run('.', 'python3', '-IB', 'scripts/strings/test_build_checkout_strings.py');
    // Every translation the committed requests ask for exists and is sound; the coverage check against the pinned
    // upstream needs the Chromium objects, like `chromium/replay.py verify --source`.
    const strings = (...args) => run('.', 'python3', '-IB', 'scripts/strings/build_checkout_strings.py', ...args);
    strings('validate');
    if (chromiumSrc) strings('check', '--source', chromiumSrc);
    else console.warn('\n[strings] Launch-locale coverage NOT checked against the pinned upstream: set AUX_CHROMIUM_SRC to a Chromium src with the pinned commits.');
    if (command === 'ci') {
      run('.', 'swift', 'test', '--package-path', 'apps/ios/Packages/AuxKit');
      run('.', process.execPath, 'apps/daemon/scripts/remote-contract.mjs', 'apps/ios');
    }
  }
}
