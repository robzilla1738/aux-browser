import {readdir, realpath} from 'node:fs/promises';
import {homedir} from 'node:os';
import path from 'node:path';
import {launcher} from '../namespaces/code-git.mjs';

export const appKey = name => name.toLowerCase().replace(/\.app$/, '').replace(/[^\p{L}\p{N}]/gu, '');
const appName = at => path.basename(at, '.app');
const within = (at, folder) => at === folder || at.startsWith(`${folder}/`);

// LaunchServices' own choice for a bundle identifier, else for a name (the display, file and alternate names, in any
// case). Both are lookups. `fullPathForApplication:` is the one public name lookup, deprecated without a successor.
const LAUNCH_SERVICES = `ObjC.import('AppKit');
function run([wanted]) {
  const workspace = $.NSWorkspace.sharedWorkspace;
  const byId = workspace.URLForApplicationWithBundleIdentifier(wanted), byName = workspace.fullPathForApplication(wanted);
  return byId.isNil() ? (byName.isNil() ? '' : byName.js) : byId.path.js;
}`;
const SHOWN_AS = '   kMDItemDisplayName = ', FEW = 8;
/** The folders read when LaunchServices has no answer, as the agent is told them. */
const APP_FOLDERS = 'the Applications folders (/Applications, /System/Applications, ~/Applications) and the apps inside the apps there';

export const REFUSED_BUNDLES = new Set(['dev.aux.browser', 'dev.aux.browser.canary', 'dev.aux.browser.daemon.computer-use', 'dev.aux.browser.computer-use']);
export const refusedApp = bundleId => REFUSED_BUNDLES.has(bundleId) || (bundleId.startsWith('dev.aux.') && !bundleId.startsWith('dev.aux.fixture.'))
  || bundleId.startsWith('org.sparkle-project.');

export function placeOf(at, home) {
  const parts = at.split('/');
  for (let i = 0; i < parts.length - 1; i++)
    if (/\.(framework|bundle|plugin|appex|xpc)$/i.test(parts[i]) || (/\.app$/i.test(parts[i]) && !/^Contents\/(Developer\/)?Applications\/[^/]+\.app(\/|$)/.test(parts.slice(i + 1).join('/'))))
      return {place: 'elsewhere'};
  // Safari's real path is in the cryptex on the Preboot volume (/Applications/Safari.app is a link to it).
  const installed = ['/Applications', '/System/Applications', '/System/Volumes/Preboot/Cryptexes/App/System/Applications', '/System/Library/CoreServices/Applications',
    '/System/Library/CoreServices/Finder.app', path.join(home, 'Applications')];
  if (installed.some(folder => within(at, folder))) return {place: 'installed'};
  return {place: 'elsewhere'};
}

/** A short command through the daemon's supervised launcher: the native policy refuses the daemon a direct spawn. */
async function supervised(file, args) {
  const result = await launcher().capture(file, args, {timeoutMs: 10000});
  if (result.exitCode !== 0) throw Error((result.stderr || result.error?.message || `${path.basename(file)} failed`).trim());
  return result;
}

/** A name as its words, a space on each side of each: " microsoft word ". */
const worded = name => ` ${name.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean).join(' ')} `;

/** The apps whose names answer `wanted` most closely: the same name, then in any case, then without spaces and
 * punctuation (those three are `exact`), then starting with it, then holding it as whole words ("Word" is Microsoft
 * Word, not 1Password), then containing it. `apps` are {path, names}. → {close, exact} */
export function closest(wanted, apps) {
  const key = appKey(wanted), words = worded(wanted);
  const ways = [name => name === wanted, name => name.toLowerCase() === wanted.toLowerCase(),
    ...key ? [name => appKey(name) === key, name => appKey(name).startsWith(key), name => worded(name).includes(words), name => appKey(name).includes(key)] : []];
  for (const [tier, answers] of ways.entries()) {
    const close = apps.filter(app => app.names.some(answers));
    if (close.length) return {close, exact: tier < 3};
  }
  return {close: [], exact: false};
}

/** An app's real path, links followed; rejects where no app is (no Info.plist: a half-built bundle is not an app). */
const bundleAt = at => realpath(path.join(at, 'Contents/Info.plist')).then(plist => path.dirname(path.dirname(plist)));

export function createMacApps({run = supervised, list = readdir, real = bundleAt, home = homedir()} = {}) {
  const roots = ['/Applications', '/System/Applications', '/System/Applications/Utilities', '/System/Library/CoreServices/Applications', path.join(home, 'Applications')];
  // The folders are read once for a run of opens, not once for each: an app installed meanwhile is found half a minute on.
  let listed = null, listedAt = -Infinity;
  const installed = () => (listed && Date.now() - listedAt < 30000 ? listed : (listedAt = Date.now(), listed = scan().catch(error => { listed = null; throw error; })));
  const appsIn = async folder => (await list(folder).catch(() => [])).filter(name => name.endsWith('.app')).map(name => path.join(folder, name));
  /** The Applications folders, one level of subfolders, the system's, and the apps an app keeps for itself. */
  async function scan() {
    const found = [];
    for (const root of roots) {
      const entries = await list(root, {withFileTypes: true}).catch(() => []);
      for (const entry of entries) {
        const at = path.join(root, entry.name);
        if (entry.name.endsWith('.app')) found.push(at);
        else if (entry.isDirectory() && !entry.name.startsWith('.') && root !== '/System/Applications') found.push(...await appsIn(at));
      }
    }
    const inside = await Promise.all(found.flatMap(app => [appsIn(path.join(app, 'Contents/Applications')), appsIn(path.join(app, 'Contents/Developer/Applications'))]));
    return [...found, ...inside.flat()];
  }
  // Cache LaunchServices lookups and plutil bundle identifiers for 30s to eliminate repeat subprocess overhead.
  const registeredCache = new Map(), identifiedCache = new Map();
  const CACHE_TTL_MS = 30000;
  // `--` ends osascript's options, so a name that starts with "-" is still only a name.
  const registered = async wanted => {
    const now = Date.now(), hit = registeredCache.get(wanted);
    if (hit && now - hit.at < CACHE_TTL_MS) return hit.value;
    const value = (await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', LAUNCH_SERVICES, '--', wanted])).stdout.trim() || null;
    registeredCache.set(wanted, {at: now, value});
    return value;
  };
  /** Every app Spotlight lists, under its file name and the name it is shown by. All of them in one query: that takes
   * a tenth of a second where a name predicate takes two or three, and the names are compared here as the folders' are. */
  async function indexed() {
    const {stdout} = await run('/usr/bin/mdfind', ['-0', '-attr', 'kMDItemDisplayName', "kMDItemContentTypeTree == 'com.apple.application-bundle'"]);
    return stdout.split('\0').map(record => record.trim().split(SHOWN_AS)).filter(([at]) => at.endsWith('.app'))
      .map(([at, shown]) => ({path: at, names: [appName(at), ...shown && shown !== '(null)' ? [appName(shown)] : []]}));
  }
  /** An app at its real path, placed; null when no app is there. */
  const placed = at => real(at).then(truth => ({app: appName(truth), path: truth, ...placeOf(truth, home)}), () => null);
  /** The bundle identifier as macOS reads it: plutil parses the Info.plist (XML, binary or JSON, comments and entities
   * included), so the refused apps and the user's yes are decided on what LaunchServices sees. */
  async function identified(app) {
    const now = Date.now(), hit = identifiedCache.get(app.path);
    if (hit && now - hit.at < CACHE_TTL_MS) return {...app, ...hit.value};
    try {
      const bundleId = (await run('/usr/bin/plutil', ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', path.join(app.path, 'Contents/Info.plist')])).stdout.trim();
      identifiedCache.set(app.path, {at: now, value: {bundleId}});
      return {...app, bundleId};
    } catch (error) { return {...app, bundleId: '', error: error.message}; }
  }
  return {
    installed,
    /** What `name` means: a name, a bundle identifier or an app's full path. → {matches, exact, refused, looked,
     * unanswered}. `matches` are {app, path, place} at real paths, the shortest first; the first few, which the agent is
     * shown, with their bundle identifiers. `exact` says whether they are the name itself, not a part of it. `refused` are the copies found where
     * Aux never opens an app, with why. `looked` names what was asked and `unanswered` what could not be, so the agent
     * never calls an app absent on half a search. */
    async resolve(name) {
      const asked = name.trim().replace(/\/+$/, '');
      if (path.isAbsolute(asked)) {
        const app = asked.endsWith('.app') ? await placed(asked) : null;
        if (!app) return {matches: [], exact: false, refused: [], looked: [asked], unanswered: []};
        return app.place === 'refused' ? {matches: [], exact: false, refused: [app], looked: [asked], unanswered: []}
          : {matches: [await identified(app)], exact: true, refused: [], looked: [asked], unanswered: []};
      }
      const wanted = asked.replace(/\.app$/i, ''), looked = [], unanswered = [];
      // A lookup that fails is passed over for the next one, and named in the answer.
      const ask = (source, lookup, none) => lookup().then(answer => (looked.push(source), answer),
        error => (unanswered.push(`${source} (${error.message.split('\n')[0]})`), none));
      const known = await ask('LaunchServices', () => registered(wanted), null);
      const registeredApp = known && await placed(known);
      if (registeredApp?.place === 'installed') return {matches: [await identified(registeredApp)], exact: true, refused: [], looked, unanswered};
      const [spotlight, folders] = await Promise.all([ask('Spotlight', indexed, []), installed()]);
      looked.push(APP_FOLDERS);
      const apps = new Map();
      // LaunchServices' answer elsewhere goes in under the name it was asked by: it may know the app by another name.
      for (const app of [...registeredApp ? [{path: known, names: [wanted]}] : [], ...spotlight, ...folders.map(at => ({path: at, names: [appName(at)]}))])
        apps.set(app.path, {path: app.path, names: [...apps.get(app.path)?.names ?? [], ...app.names]});
      const {close, exact} = closest(wanted, [...apps.values()]);
      const found = new Map();
      for (const app of await Promise.all(close.map(app => placed(app.path)))) if (app) found.set(app.path, app);
      const all = [...found.values()].sort((a, b) => a.path.length - b.path.length || a.path.localeCompare(b.path));
      const usable = all.filter(app => app.place !== 'refused'), refused = all.filter(app => app.place === 'refused');
      // The ones shown are identified in parallel, so an app Aux never works in (a build copy of Aux's own) is
      // never offered: until a few are left, or none.
      const matches = [];
      for (let at = 0; at < usable.length;) {
        if (matches.length >= FEW) { matches.push(...usable.slice(at)); break; }
        const need = FEW - matches.length;
        const batch = await Promise.all(usable.slice(at, at + need).map(identified));
        at += batch.length;
        for (const named of batch) {
          if (named.bundleId && refusedApp(named.bundleId)) refused.push({...named, why: 'Aux never works in it'});
          else matches.push(named);
        }
      }
      return {matches, exact, refused, looked, unanswered};
    },
    /** Requests a background launch (`open -g`). mac_open reuses existing windows to avoid app-specific reopen behavior. `target`, a file or
     * URL, is opened in that app (`open -a`), as double-clicking it there would. */
    open: (app, target) => run('/usr/bin/open', target === undefined ? ['-g', app.path] : ['-g', '-a', app.path, target]).then(() => {}),
    /** Brings an app forward for the user (the needs-you option). */
    activate: bundleId => run('/usr/bin/open', ['-b', bundleId]).then(() => {}),
  };
}
