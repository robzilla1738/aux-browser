#!/usr/bin/env node
// Checks the built worker and content scripts, and records what they are.
//
//   node build/worker/check.mjs <dist> [manifest.json]
//
// The rules: each file exists and is within its budget (budgets.json; the content script every page gets is
// held far under today's 294,398 bytes, not merely under it); each path is one Chromium accepts
// (manifest-check.mjs); no file carries remote code or a way to run text as code; a content script has no
// import. It also lists every chrome.* member the sources call, by namespace, and with a manifest given, the
// permissions those need that the manifest lacks.
// Writes <dist>/aux-worker/worker.json.
import {createHash} from 'node:crypto';
import {existsSync, readFileSync, readdirSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

// What `Aux.callExtensionMV3Api` may call is a list of names, not calls the source scan can see.
import {MV3_ALLOWED} from '../../src/worker/commands.ts';
import {CATALOGUE} from '../../src/platform/filter-lists.ts';
import {unsafePathReason} from './manifest-check.mjs';
import {auxPorts} from '../../../../scripts/lib/aux-ports.mjs';

export const RECORD = 'aux-worker/worker.json';

/** The daemon on this machine, at the one port this build compiled in. */
const daemonAddress = port => new RegExp(`^https?://127\\.0\\.0\\.1:${port}(?:[/"'\`$]|$)`);
/** Exact built-in addresses. Site patterns register browser surfaces and never load remote code. */
const ALLOWED_URLS = [/^http:\/\/www\.w3\.org\/2000\/svg$/, /^https:\/\/mail\.google\.com\/\*$/, /^https:\/\/app\.slack\.com\/\*$/,
  // A person's own Remix site, as its user script's match pattern (`https://<host>/*`).
  /^https:\/\/\$\{\w+\.host\}\/\*$/];
/** And, in the worker alone, the filter lists' addresses: it hands them to the browser's ad blocker, which fetches them; the worker loads none (first-filters.ts). */
const FILTER_LISTS = new Set([...CATALOGUE.recommended, ...CATALOGUE.regional].map(list => list.url));
// Work in Aux is registered on GitHub's PR and issue pages through documentUrlPatterns.
const GITHUB_MENU_PATTERNS = new Set(['https://github.com/*/*', 'https://github.com/*/*/pull/*', 'https://github.com/*/*/issues/*']);
const RUNS_TEXT = [
  [/\beval\s*\(/, 'eval'],
  [/\bnew\s+Function\s*\(/, 'new Function'],
  [/\bimportScripts\s*\(/, 'importScripts'],
  [/\bset(?:Timeout|Interval)\s*\(\s*["'`]/, 'a timer given text'],
  [/\.innerHTML\s*=|\.outerHTML\s*=|insertAdjacentHTML\s*\(|document\.write\s*\(/, 'markup written as text'],
];

/** What in a built file would be refused by the extension's content security policy, or should be. */
export function scriptProblems(file, code, daemonPort = auxPorts().daemon) {
  const problems = [];
  const allowed = [daemonAddress(daemonPort), ...ALLOWED_URLS];
  for (const [url] of code.matchAll(/(?:https?:)?\/\/[a-z0-9.-]+\.[a-z]{2,}[^\s"'`)]*|https?:\/\/[^\s"'`)]+/gi)) {
    if (!/^https?:/.test(url)) continue;
    const workerValue = file === 'aux-worker/background.js' && (FILTER_LISTS.has(url) || GITHUB_MENU_PATTERNS.has(url));
    if (!allowed.some(address => address.test(url)) && !workerValue) problems.push(`${file}: names a remote address: ${url}`);
  }
  for (const [pattern, what] of RUNS_TEXT) if (pattern.test(code)) problems.push(`${file}: uses ${what}`);
  if (file.startsWith('aux-content/') && /\bimport\s*\(|^\s*import\s|\bexport\s/m.test(code)) problems.push(`${file}: a content script cannot import or export`);
  return problems;
}

/** Which manifest permission a chrome namespace needs; null needs none (or is a manifest key of its own). */
export const PERMISSION_OF = {
  action: null, extension: null, i18n: null, runtime: null, windows: null,
  alarms: 'alarms', bookmarks: 'bookmarks', cookies: 'cookies', sessions: 'sessions', topSites: 'topSites', contextMenus: 'contextMenus', debugger: 'debugger', downloads: 'downloads', history: 'history', management: 'management', notifications: 'notifications',
  scripting: 'scripting', sidePanel: 'sidePanel', offscreen: 'offscreen', privacy: 'privacy', tabGroups: 'tabGroups', tabCapture: 'tabCapture', userScripts: 'userScripts', storage: 'storage', tabs: 'tabs', webNavigation: 'webNavigation',
  // Aux's private namespaces, each given by its own permission (native-apis.md).
  auxAccount: 'dev.aux.ext.private.account', auxBrowserPreferences: 'dev.aux.ext.private.browserPreferences', auxNotification: 'dev.aux.ext.private.notification', auxBrowserImport: 'dev.aux.ext.private.browserImport', auxAdblock: 'dev.aux.ext.private.adblock',
};

/** Every chrome.<namespace>.<member> the sources call, as {namespace: [member…]}. Tests and stand-ins are left out. */
export function chromeApis(sources) {
  const used = {};
  for (const source of sources) {
    // Comments name APIs the code does not call.
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    // A namespace handed over whole (`menus: chrome.contextMenus`) is recorded with no member.
    for (const [, namespace, member] of code.matchAll(/(?<![\w/.])chrome\.([A-Za-z]\w*)(?:\??\.([A-Za-z]\w*))?/g)) (used[namespace] ??= new Set()).add(member ?? '*');
  }
  return Object.fromEntries(Object.entries(used).sort().map(([namespace, members]) => [namespace, [...members].sort()]));
}

function sourcesUnder(folder) {
  return readdirSync(folder, {recursive: true, withFileTypes: true})
    .filter(entry => entry.isFile() && /\.m?[jt]s$/.test(entry.name) && !/\.test\.m?[jt]s$/.test(entry.name) && !entry.parentPath.includes('testing'))
    .map(entry => readFileSync(path.join(entry.parentPath, entry.name), 'utf8'));
}

export function checkWorkerDist(dist, root, manifest) {
  const budgets = JSON.parse(readFileSync(new URL('./budgets.json', import.meta.url), 'utf8'));
  const problems = [];
  const files = {};
  for (const [file, budget] of Object.entries(budgets.files)) {
    // The manifest or chrome.scripting names each of these, and Chromium refuses a path it deems unsafe.
    const unsafe = unsafePathReason(file);
    if (unsafe) problems.push(`${file} ${unsafe}`);
    if (!existsSync(path.join(dist, file))) {
      problems.push(`${file} is missing`);
      continue;
    }
    const code = readFileSync(path.join(dist, file));
    files[file] = {bytes: code.length, budget, sha256: createHash('sha256').update(code).digest('hex')};
    if (code.length > budget) problems.push(`${file}: ${code.length} bytes, over its budget of ${budget}`);
    problems.push(...scriptProblems(file, code.toString('utf8')));
  }
  const everyPageBytes = budgets.everyPage.reduce((bytes, file) => bytes + (files[file]?.bytes ?? 0), 0);
  if (everyPageBytes >= budgets.baseline.everyPageBytes) problems.push(`every page is given ${everyPageBytes} bytes, not less than today's ${budgets.baseline.everyPageBytes}`);
  const apis = {worker: chromeApis(sourcesUnder(path.join(root, 'src/worker'))), content: chromeApis(sourcesUnder(path.join(root, 'src/content')))};
  const merged = chromeApis([...sourcesUnder(path.join(root, 'src/worker')), ...sourcesUnder(path.join(root, 'src/content')), [...MV3_ALLOWED].join(';')]);
  const unknown = Object.keys(merged).filter(namespace => !(namespace in PERMISSION_OF));
  if (unknown.length) problems.push(`no permission is recorded for chrome.${unknown.join(', chrome.')}: add it to PERMISSION_OF`);
  const permissions = [...new Set(Object.keys(merged).map(namespace => PERMISSION_OF[namespace]).filter(Boolean))].sort();
  const missing = manifest ? permissions.filter(permission => !(manifest.permissions ?? []).includes(permission)) : undefined;
  if (missing?.length) problems.push(`the manifest lacks: ${missing.join(', ')}`);
  if (problems.length) throw new Error(`the worker build cannot ship:\n  ${problems.join('\n  ')}`);
  return {
    baseline: budgets.baseline,
    files,
    everyPageBytes,
    chromeApis: merged,
    chromeApisBy: apis,
    permissions,
    ...(manifest ? {unusedManifestPermissions: (manifest.permissions ?? []).filter(permission => !permissions.includes(permission)).sort()} : {}),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [dist, manifestPath] = process.argv.slice(2);
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const record = checkWorkerDist(dist, root, manifestPath ? JSON.parse(readFileSync(manifestPath, 'utf8')) : undefined);
  console.log(JSON.stringify(record, null, 2));
}
