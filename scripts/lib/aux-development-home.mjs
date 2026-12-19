// A development build runs beside an installed Aux without ever reaching it. It was built for its own loopback ports
// (aux-ports.json), it opens in a home of its own, which the browser hands its daemon and helpers in place of the account's,
// and it runs signed ad hoc (scripts/release/sign.py), with no team and no Keychain access group of Aux's.
import {spawnSync} from 'node:child_process';
import {chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm} from 'node:fs/promises';
import {createServer} from 'node:net';
import {tmpdir, userInfo} from 'node:os';
import {isAbsolute, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {auxPorts} from './aux-ports.mjs';

const {daemon, browserCdp} = auxPorts(true);
/** The loopback ports a development build binds: its daemon and its browser's CDP authority. */
export const AUX_PORTS = [daemon, browserCdp];
/** The folder, in a build output, of its ad hoc signed copy. */
export const SIGNED = 'signed-development';
const SIGN = fileURLToPath(new URL('../release/sign.py', import.meta.url));
/** What a launch passes on from this shell: what a login session would. */
const SESSION = ['PATH', 'TMPDIR', 'TZ', 'LANG', 'LC_CTYPE', 'LC_MESSAGES'];

const session = env => Object.fromEntries(SESSION.filter(key => env[key] !== undefined).map(key => [key, env[key]]));

/** The browser's environment: the session's variables and the development home, under every name it is read by. */
export const launchEnvironment = (home, env = process.env) =>
  ({...session(env), HOME: home, CFFIXED_USER_HOME: home, AUX_DEVELOPMENT_HOME: home});

/** The folders every account's home has, which the browser opens its state and preferences under, made private where
 * missing: it holds a development home to the same rules as an account's and never makes them itself. */
export const HOME_FOLDERS = ['Library', 'Library/Application Support', 'Library/Caches', 'Library/Preferences'];

/** The account's login keychain, where a development build keeps its Keychain items. */
export const loginKeychain = (account = userInfo().homedir) => join(account, 'Library/Keychains/login.keychain-db');

/** The keychain preferences of a home, which macOS reads from the HOME a process runs with. */
const KEYCHAIN_PREFERENCES = 'Library/Preferences/com.apple.security.plist';

async function exists(path) {
  return lstat(path).then(() => true, error => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
}

async function furnish(home) {
  for (const folder of HOME_FOLDERS) {
    await mkdir(join(home, folder), {mode: 0o700}).catch(error => {
      if (error.code !== 'EEXIST') throw error;
    });
  }
  // macOS finds the keychains a process uses through its HOME's preferences, and a new home names none, so every
  // Keychain lookup in the browser and its daemon would fail and ask to create one. The home names the account's login
  // keychain as its default and its search list, unless it already names keychains of its own.
  if (!await exists(join(home, KEYCHAIN_PREFERENCES))) {
    const env = {...session(process.env), HOME: home, CFFIXED_USER_HOME: home};
    for (const command of ['list-keychains', 'default-keychain']) {
      const result = spawnSync('/usr/bin/security', [command, '-d', 'user', '-s', loginKeychain()], {env, encoding: 'utf8'});
      if (result.status !== 0) throw Error(`Could not name the login keychain in ${home}: ${result.stderr || result.error}`);
    }
    if (!await exists(join(home, KEYCHAIN_PREFERENCES))) throw Error(`Could not name the login keychain in ${home}`);
  }
  return home;
}

/** A home for one launch: a new private folder under the temporary folder. */
export async function temporaryHome() {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'aux-development-home-')));
  await chmod(home, 0o700);
  return furnish(home);
}

/** A home kept between launches: an existing private folder of this user's, never the account's own home. */
export async function persistentHome(path, accountHome = userInfo().homedir) {
  if (!isAbsolute(path)) throw Error(`--home must be an absolute path: ${path}`);
  const home = await realpath(path).catch(() => {
    throw Error(`--home must be an existing folder: ${path}`);
  });
  const entry = await lstat(home);
  if (!entry.isDirectory() || entry.uid !== process.getuid() || (entry.mode & 0o777) !== 0o700) {
    throw Error(`--home must be a folder of yours with mode 0700: ${home}`);
  }
  if (home === await realpath(accountHome).catch(() => accountHome)) {
    throw Error('--home must not be your account\'s home: the development build would open the Aux state there.');
  }
  return furnish(home);
}

/** The build output's ad hoc signed Aux.app, signed once per assembly: a copy whose sign receipt names this assembly's
 * receipt is reused, any other is replaced. */
export async function adhocSigned(folder, receiptSha256, sign = signAdhoc) {
  const out = join(folder, SIGNED);
  const signs = async () => JSON.parse(await readFile(join(out, 'sign-receipt.json'), 'utf8').catch(() => 'null'));
  const current = signed => signed?.identity === 'adhoc' && signed.assemblySha256 === receiptSha256;
  if (!current(await signs())) {
    await rm(out, {recursive: true, force: true});
    await sign(folder, out);
    if (!current(await signs())) throw Error(`${out} is not the ad hoc signed copy of this assembly.`);
  }
  return join(out, 'Aux.app');
}

function signAdhoc(folder, out, env = process.env) {
  console.error(`Signing ${folder} ad hoc into ${out}`);
  // Only the session's variables: a release profile or crash DSN in this shell has no place in a development build.
  const result = spawnSync('python3', ['-IB', SIGN, '--assembly', folder, '--identity', 'adhoc', out],
    {env: session(env), stdio: ['ignore', 'inherit', 'inherit']});
  if (result.error || result.status !== 0) throw Error(`Signing failed (${result.error?.message ?? `exit ${result.status}`}).`);
}

/** Returns once no other development build holds the development ports. Binds and releases each; sends nothing. */
export async function assertAuxPortsFree(ports = AUX_PORTS) {
  for (const port of ports) {
    const server = createServer();
    await new Promise((resolve, reject) => {
      server.once('error', error => reject(error.code === 'EADDRINUSE'
        ? Error(`127.0.0.1:${port} is in use, most likely by another development build of Aux. Quit it first.`)
        : error));
      server.listen({host: '127.0.0.1', port, exclusive: true}, resolve);
    });
    await new Promise(resolve => server.close(resolve));
  }
}
