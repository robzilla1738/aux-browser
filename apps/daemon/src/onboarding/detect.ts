import {copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';

const APP_FOLDERS = () => ['/Applications', path.join(os.homedir(), 'Applications'), '/System/Applications'];
const support = () => path.join(os.homedir(), 'Library', 'Application Support');
const hasApp = (app: string) => APP_FOLDERS().some(folder => existsSync(path.join(folder, `${app}.app`)));
const readJson = (file: string): Record<string, unknown> | undefined => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
};

/** The browsers, in the page's order. `data` is the Chromium data folder under Application Support; none for Safari and Firefox. */
export const BROWSERS: readonly {id: string; name: string; app: string; data?: string}[] = [
  {id: 'chrome', name: 'Google Chrome', app: 'Google Chrome', data: 'Google/Chrome'},
  {id: 'safari', name: 'Safari', app: 'Safari'},
  {id: 'edge', name: 'Microsoft Edge', app: 'Microsoft Edge', data: 'Microsoft Edge'},
  {id: 'brave', name: 'Brave', app: 'Brave Browser', data: 'BraveSoftware/Brave-Browser'},
  {id: 'arc', name: 'Arc', app: 'Arc', data: 'Arc'},
  {id: 'chatgpt-atlas', name: 'ChatGPT Atlas', app: 'ChatGPT Atlas', data: 'com.openai.atlas/browser-data/host'},
  {id: 'comet', name: 'Comet', app: 'Comet', data: 'Comet'},
  {id: 'dia', name: 'Dia', app: 'Dia', data: 'Dia'},
  {id: 'firefox', name: 'Firefox', app: 'Firefox'},
];

/** Chromium's times are microseconds since 1601, past JavaScript's safe integers: bound as BigInt, read in SQL as
 * milliseconds since 1601 (`<column> / 1000`). */
const WEBKIT_EPOCH_MS = 11_644_473_600_000;
const toMs = (since1601Ms: number) => Math.round(since1601Ms - WEBKIT_EPOCH_MS);
const toWebkit = (ms: number) => BigInt(Math.round(ms + WEBKIT_EPOCH_MS)) * 1000n;

/** Runs `read` on a read-only temporary copy of a SQLite file (with its WAL and SHM). A file that cannot be read gives `fallback`. */
export function withCopy<T>(file: string, read: (database: DatabaseSync) => T, fallback: T): T {
  if (!existsSync(file)) return fallback;
  const folder = mkdtempSync(path.join(os.tmpdir(), 'aux-history-'));
  try {
    const copy = path.join(folder, 'History');
    copyFileSync(file, copy);
    for (const suffix of ['-wal', '-shm', '-journal']) if (existsSync(file + suffix)) copyFileSync(file + suffix, copy + suffix);
    const database = new DatabaseSync(copy, {readOnly: true});
    try {
      return read(database);
    } finally {
      database.close();
    }
  } catch {
    return fallback;
  } finally {
    rmSync(folder, {recursive: true, force: true});
  }
}

/** A Chromium browser's data folder: the folder itself, or its `User Data`. */
const dataFolder = (data: string) => {
  const folder = path.join(support(), data);
  return existsSync(path.join(folder, 'User Data')) ? path.join(folder, 'User Data') : folder;
};

/** An address that looks like one person's email: what a browser keeps as its signed-in account's name. */
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** The profiles a Chromium data folder holds, in Local State's saved order, then any others it knows; folders that exist.
 * `email` is the account the profile is signed in to, as the browser itself lists it (`user_name`). */
export function chromiumProfiles(folder: string, browserId?: string): {id: string; name: string; activeTime?: number; email?: string}[] {
  const state = readJson(path.join(folder, 'Local State')) as {profile?: {profiles_order?: string[]; info_cache?: Record<string, {name?: string; active_time?: number; user_name?: string}>}} | undefined;
  const info = state?.profile?.info_cache;
  let ids: string[];
  if (info) ids = [...new Set([...state?.profile?.profiles_order ?? [], ...Object.keys(info)])];
  else {
    const pattern = browserId === 'chatgpt-atlas' ? /^(Default|Profile .+|user-.+)$/ : /^(Default|Profile .+)$/;
    ids = (() => { try { return readdirSync(folder); } catch { return []; } })().filter(name => pattern.test(name)).sort();
  }
  return ids.filter(id => existsSync(path.join(folder, id))).map(id => {
    const email = info?.[id]?.user_name?.trim();
    return {id, name: info?.[id]?.name || id, ...info?.[id]?.active_time ? {activeTime: info[id].active_time * 1000} : {}, ...email && EMAIL.test(email) ? {email} : {}};
  });
}

/** The addresses this Mac's Chromium browsers are signed in to, the most recently used profile's first, each once: what the
 * sign-in field suggests. Only each browser's Local State is read (no History copy), and nothing leaves the Mac. */
export const signedInEmails = (): string[] =>
  newestEmails(BROWSERS.filter(browser => browser.data && hasApp(browser.app)).flatMap(browser => chromiumProfiles(dataFolder(browser.data!), browser.id)));

/** Profiles' emails, the most recently used first, each once whatever its case. */
export function newestEmails(profiles: readonly {email?: string; activeTime?: number}[]): string[] {
  const seen = new Set<string>();
  return profiles.filter(profile => profile.email).sort((a, b) => (b.activeTime ?? 0) - (a.activeTime ?? 0))
    .map(profile => profile.email!).filter(email => !seen.has(email.toLowerCase()) && Boolean(seen.add(email.toLowerCase())));
}

export function detectBrowsers(now = Date.now()) {
  const since = toWebkit(now - 7 * 86_400_000);
  return BROWSERS.filter(browser => hasApp(browser.app)).map(browser => {
    const profiles = browser.data ? chromiumProfiles(dataFolder(browser.data), browser.id).map(profile => {
      const history = path.join(dataFolder(browser.data!), profile.id, 'History');
      const {visits, latest} = withCopy(history, database => {
        const row = database.prepare('SELECT COUNT(*) AS visits FROM visits WHERE visit_time >= ?').get(since) as {visits: number};
        const last = database.prepare('SELECT MAX(visit_time) / 1000 AS latest FROM visits').get() as {latest: number | null};
        return {visits: Number(row.visits), latest: last.latest ? toMs(last.latest) : undefined};
      }, {visits: 0, latest: undefined as number | undefined});
      const lastUsedAt = profile.activeTime ?? latest;
      return {id: profile.id, name: profile.name, visitsLast7Days: visits, ...lastUsedAt ? {lastUsedAt} : {}};
    }) : [];
    return {name: browser.name, profiles};
  });
}

const MANAGERS = [
  {id: '1password', name: '1Password', app: '1Password', extension: 'aeblfdkhhhdcdjpifhhbdiojplfjncoa'},
  {id: 'apple-passwords', name: 'Apple Passwords', app: 'Passwords', extension: 'pejdijmoenmkgeppbflobdenhhabjlaj'},
  {id: 'bitwarden', name: 'Bitwarden', app: 'Bitwarden', extension: 'nngceckbapebfimnlniiiahkandclblb'},
  {id: 'dashlane', name: 'Dashlane', app: 'Dashlane', extension: 'fdjamakpfbbddfjaooikfcpapjohcfmg'},
  {id: 'lastpass', name: 'LastPass', app: 'LastPass', extension: 'hdokiejnpimakedhajhdlcegeplioahd'},
  {id: 'nordpass', name: 'NordPass', app: 'NordPass', extension: 'eiaeiblijfjekdanodkjadfinkhbfgcd'},
  {id: 'proton-pass', name: 'Proton Pass', app: 'Proton Pass', extension: 'ghmbeldphafepmbegfdlkpapadhbakde'},
] as const;

/** Whether a profile folder has the extension: its folder, its settings, or its entry in either preferences file. */
export function hasExtension(profile: string, extension: string) {
  if (existsSync(path.join(profile, 'Extensions', extension)) || existsSync(path.join(profile, 'Local Extension Settings', extension))) return true;
  return ['Preferences', 'Secure Preferences'].some(file => {
    const settings = (readJson(path.join(profile, file)) as {extensions?: {settings?: Record<string, unknown>}} | undefined)?.extensions?.settings;
    return !!settings && Object.hasOwn(settings, extension);
  });
}

export function detectPasswordManagers({currentProfilePath}: {currentProfilePath?: string} = {}) {
  const profiles = BROWSERS.filter(browser => browser.data && hasApp(browser.app)).flatMap(browser =>
    chromiumProfiles(dataFolder(browser.data!), browser.id).map(profile => ({browser, profile, folder: path.join(dataFolder(browser.data!), profile.id)})));
  const found = MANAGERS.map(manager => {
    const extensions = profiles.filter(({folder}) => hasExtension(folder, manager.extension)).map(({browser, profile}) =>
      ({type: 'browser-extension', label: `${browser.name} ${profile.name}`, browserName: browser.name, profileName: profile.name}));
    const app = hasApp(manager.app) ? [{type: 'local-app', label: 'App installed'}] : [];
    const currentProfileInstalled = !!currentProfilePath && hasExtension(currentProfilePath, manager.extension);
    return {id: manager.id, metadata: {detectionSources: [...extensions, ...app], currentProfileInstalled}, byExtension: extensions.length > 0};
  }).filter(manager => manager.metadata.detectionSources.length > 0 || manager.metadata.currentProfileInstalled);
  return [...found.filter(manager => manager.byExtension), ...found.filter(manager => !manager.byExtension)].map(({byExtension: _, ...manager}) => manager);
}

/** The newest change in `folder`, four folders deep. */
export function newestChange(folder: string, depth = 4): number {
  let newest = 0;
  const walk = (at: string, left: number) => {
    let entries;
    try {
      entries = readdirSync(at, {withFileTypes: true});
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(at, entry.name);
      try {
        newest = Math.max(newest, statSync(full).mtimeMs);
      } catch {
        continue;
      }
      if (entry.isDirectory() && left > 1) walk(full, left - 1);
    }
  };
  walk(folder, depth);
  return Math.round(newest);
}

/** What `analyzeUserApps` skips: link shorteners and sign-in hosts. */
const SHORTENERS = new Set(['t.co', 'l.facebook.com', 'lm.facebook.com', 'bit.ly', 'youtu.be', 'goo.gl']);
const SIGN_IN = /^(accounts|account|auth|login|signin|sso|oauth|id)\./;
const isLocalHost = (host: string) => !host || host === 'localhost' || host === '127.0.0.1' || host.endsWith('.localhost');
// Chromium page transitions: the core type is the low byte.
const TYPED = new Set([1, 5, 9, 10]), SUBFRAME = new Set([3, 4]), FORM_SUBMIT = 7;

type HostStats = {visits: number; dwellUs: number; typed: number; weekday: number; weekend: number; login: boolean; last: number; urls: Set<string>; days: Set<string>; paths: Map<string, number>; searches: number};

/** Aux's own history: every profile folder with a `History` under Aux's Application Support folder, which keeps them in
 * its `User Data`. */
export function auxProfiles(root = path.join(support(), 'Aux')): string[] {
  return [root, path.join(root, 'User Data')].flatMap(folder => {
    try {
      return readdirSync(folder).filter(name => existsSync(path.join(folder, name, 'History'))).map(name => path.join(folder, name));
    } catch {
      return [];
    }
  });
}

export function analyzeUserApps({days = 30, limit = 60}: {days?: number; limit?: number} = {}, {profiles = auxProfiles(), now = Date.now()}: {profiles?: string[]; now?: number} = {}) {
  const startTime = now - days * 86_400_000;
  const hosts = new Map<string, HostStats>();
  let scannedVisits = 0, copyMs = 0, queryMs = 0;
  for (const profile of profiles) {
    const began = performance.now();
    const rows = withCopy(path.join(profile, 'History'), database => {
      const copied = performance.now();
      copyMs += copied - began;
      const found = database.prepare(`SELECT urls.url AS url, visits.visit_time / 1000 AS time, visits.visit_duration AS duration, visits.transition AS transition,
        EXISTS (SELECT 1 FROM keyword_search_terms WHERE keyword_search_terms.url_id = urls.id) AS search
        FROM visits JOIN urls ON urls.id = visits.url WHERE visits.visit_time >= ? AND urls.hidden = 0`).all(toWebkit(startTime)) as {url: string; time: number; duration: number; transition: number; search: number}[];
      queryMs += performance.now() - copied;
      return found;
    }, [] as {url: string; time: number; duration: number; transition: number; search: number}[]);
    scannedVisits += rows.length;
    for (const row of rows) {
      let url: URL;
      try {
        url = new URL(row.url);
      } catch {
        continue;
      }
      const core = Number(row.transition) & 0xff;
      if ((url.protocol !== 'http:' && url.protocol !== 'https:') || isLocalHost(url.hostname) || SUBFRAME.has(core)) continue;
      const host = url.hostname.replace(/^www\./, ''), at = new Date(toMs(row.time));
      const stats = hosts.get(host) ?? {visits: 0, dwellUs: 0, typed: 0, weekday: 0, weekend: 0, login: false, last: 0, urls: new Set(), days: new Set(), paths: new Map(), searches: 0};
      stats.visits++;
      stats.dwellUs += Number(row.duration) || 0;
      if (TYPED.has(core)) stats.typed++;
      if (at.getDay() === 0 || at.getDay() === 6) stats.weekend++;
      else stats.weekday++;
      if (core === FORM_SUBMIT) stats.login = true;
      stats.last = Math.max(stats.last, at.getTime());
      stats.urls.add(url.origin + url.pathname);
      stats.days.add(at.toDateString());
      const first = url.pathname.split('/').filter(Boolean)[0];
      if (first) stats.paths.set(first, (stats.paths.get(first) ?? 0) + 1);
      if (row.search) stats.searches++;
      hosts.set(host, stats);
    }
  }
  let droppedHosts = 0, totalVisits = 0;
  const apps = [...hosts].flatMap(([host, stats]) => {
    totalVisits += stats.visits;
    const dropped = SHORTENERS.has(host) || SIGN_IN.test(host) || (stats.urls.size / stats.visits >= 0.9 && stats.dwellUs < 1_000_000)
      || stats.visits < 5 || (stats.days.size === 1 && stats.visits < 20);
    if (dropped) return (droppedHosts++, []);
    return [{host, score: Math.round(stats.days.size * Math.log(1 + stats.visits) * 10) / 10, visits: stats.visits, activeDays: stats.days.size, urls: stats.urls.size, typedVisits: stats.typed,
      hasLoginForm: stats.login, weekdayVsWeekend: `${stats.weekday}/${stats.weekend}`, searchQueries: stats.searches, lastVisitAt: stats.last,
      topPaths: [...stats.paths].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([segment, visits]) => ({path: `/${segment}`, visits}))}];
  }).sort((a, b) => b.score - a.score || Number(b.hasLoginForm) - Number(a.hasLoginForm)).slice(0, limit);
  return {window: {startTime, endTime: now, days}, profiles: profiles.length, scannedVisits, totalVisits, droppedHosts, apps, timings: {copyMs: Math.round(copyMs), queryMs: Math.round(queryMs)}};
}
