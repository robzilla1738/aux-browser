import {t, uiLanguage} from '../strings/t.ts';

/** A source as `getImportSources()` gives it, as far as the pages read it: a browser on this Mac, the profiles the importer
 * can read (their ids are the ones `startImport` takes) and the kinds it brings over, by the names `startImport` takes. */
export type Source = {id: string; name: string; installed?: boolean; icon?: string; profiles?: {id: string; name: string; encryptedBookmarks?: boolean}[]; requiresFileImport?: boolean; readsBookmarks?: boolean; supportedDataKinds?: string[]};
/** The source for any browser's bookmarks exported as an HTML file (the Netscape bookmark file every browser writes). */
export const BOOKMARKS_FILE = 'bookmarks-file';
export type Detected = {id: string; lastUsedAt?: number; profiles?: {id: string; name: string; detail?: string; lastUsedAt?: number}[]};

export type DetectedBrowser = {name: string; profiles: {id: string; name: string; visitsLast7Days?: number; lastUsedAt?: number}[]};
/** The import sources' ids by the browser names the daemon gives. */
const BROWSER_IDS: Readonly<Record<string, string>> = {'Google Chrome': 'chrome', Safari: 'safari', 'Microsoft Edge': 'edge', Brave: 'brave', Arc: 'arc', 'ChatGPT Atlas': 'chatgpt-atlas', Comet: 'comet', Dia: 'dia', Firefox: 'firefox'};

/** The daemon's detected browsers as the import targets read them: each by its source id, last used when its newest profile was. A browser not in the list is left out. */
export function detectedOf(browsers: readonly DetectedBrowser[]): Detected[] {
  return browsers.flatMap(browser => {
    const id = BROWSER_IDS[browser.name];
    if (!id) return [];
    const times = browser.profiles.flatMap(profile => (profile.lastUsedAt === undefined ? [] : [profile.lastUsedAt]));
    return [{id, ...(times.length ? {lastUsedAt: Math.max(...times)} : {}), profiles: browser.profiles.map(({id: profileId, name, lastUsedAt}) => ({id: profileId, name, ...(lastUsedAt === undefined ? {} : {lastUsedAt})}))}];
  });
}

/** `onboarding.detectPasswordManagers` answers ids alone; each takes its name from the managers' own list, else its id. */
export function namedManagers<Manager extends {id: string; name: string}>(detected: readonly {id: string}[], all: readonly Manager[]): Manager[] {
  return detected.map(found => all.find(manager => manager.id === found.id) ?? ({id: found.id, name: found.id} as Manager));
}

export type CompletedImport = {targetId: string; dataKinds: readonly KindId[]};

export type Target = {
  id: string;
  kind: 'file' | 'profile' | 'source';
  sourceId: string;
  profileId?: string;
  label: string;
  /** The installed app's own icon (a data URL) when the browser sends one. */
  icon?: string;
  description?: string;
  detected: boolean;
  alreadyImported: boolean;
  completedKinds: readonly KindId[];
  lastUsedAt: number;
};

/** Source profile ids and completed categories come from the importer. A
 * legacy receipt supplies only an id, which cannot identify which data landed. */
export function targets(sources: readonly Source[], detected: readonly Detected[], completed: readonly (CompletedImport | string)[]): Target[] {
  return sources
    .filter(source => source.installed !== false)
    .flatMap((source): Target[] => {
      const found = detected.find(each => each.id === source.id);
      // The browser names its own sources; the bookmarks file is no browser's, so its name is Aux's, in the page's language.
      const common = {sourceId: source.id, label: source.id === BOOKMARKS_FILE ? t('Bookmarks file (HTML)') : source.name, icon: source.icon, detected: found !== undefined || source.installed === true};
      const target = (id: string, more: Partial<Target> & Pick<Target, 'kind'>): Target => {
        // A new export from the same browser is a different input.
        const receipt = more.kind === 'file' ? undefined : completed.find(each => typeof each !== 'string' && each.targetId === id);
        const completedKinds = typeof receipt === 'object' ? receipt.dataKinds : [];
        const supported = kindsOf(source);
        return {id, ...common, completedKinds, alreadyImported: supported.length > 0 && supported.every(kind => completedKinds.includes(kind.id)), lastUsedAt: found?.lastUsedAt ?? 0, ...more};
      };
      if (source.requiresFileImport) return [target(source.id, {kind: 'file'})];
      if (source.profiles?.length) return source.profiles.map(profile => target(`${source.id}:${profile.id}`, {kind: 'profile', profileId: profile.id, description: profile.name, lastUsedAt: found?.profiles?.find(each => each.id === profile.id)?.lastUsedAt ?? found?.lastUsedAt ?? 0}));
      return [target(source.id, {kind: 'source'})];
    });
}

/** The first detected and not imported, else the first not imported, else the first. */
export const firstChoice = (all: readonly Target[]): Target | undefined => all.find(target => target.detected && !target.alreadyImported) ?? all.find(target => !target.alreadyImported) ?? all[0];

export type Browser = {sourceId: string; name: string; icon?: string; lastUsedAt: number; isImported: boolean; targets: Target[]};

/** The browsers as tiles: Arc first, then by last use, and a bookmarks file last; a browser is imported once all its targets are. */
export function browsers(all: readonly Target[]): Browser[] {
  const byId = new Map<string, Browser>();
  for (const target of all) {
    const browser = byId.get(target.sourceId) ?? {sourceId: target.sourceId, name: target.label, icon: target.icon, lastUsedAt: 0, isImported: true, targets: []};
    byId.set(target.sourceId, {...browser, lastUsedAt: Math.max(browser.lastUsedAt, target.lastUsedAt), isImported: browser.isImported && target.alreadyImported, targets: [...browser.targets, target]});
  }
  const isArc = (browser: Browser) => browser.sourceId.toLowerCase() === 'arc';
  const isFile = (browser: Browser) => browser.sourceId === BOOKMARKS_FILE;
  return [...byId.values()].sort((a, b) => Number(isFile(a)) - Number(isFile(b)) || Number(isArc(b)) - Number(isArc(a)) || b.lastUsedAt - a.lastUsedAt);
}

const TILES = 3;
/** The first three as tiles; the fourth and later fold into one "Others" tile showing "+N". */
export const tiles = (all: readonly Browser[]): {shown: Browser[]; others: Browser[]} => ({shown: all.slice(0, TILES), others: all.slice(TILES)});

export const KINDS = [
  {id: 'spaces', label: t('Spaces and pins')},
  {id: 'bookmarks', label: t('Bookmarks')},
  {id: 'history', label: t('History')},
  {id: 'tabs', label: t('Open tabs')},
  {id: 'cookies', label: t('Stay signed in to sites')},
  {id: 'extensions', label: t('Extensions')},
  {id: 'passwords', label: t('Passwords')},
  {id: 'searchEngine', label: t('Default search engine')},
] as const;
export type KindId = (typeof KINDS)[number]['id'];

/** The kinds a source brings over, in the dialog's order: those it names (`supportedDataKinds`). A source that names none
 * supports them all. */
export const kindsOf = (source: Source | undefined) => KINDS.filter(kind => !source?.supportedDataKinds || source.supportedDataKinds.includes(kind.id));
/** A kind every chosen target already brought over: it is shown as imported and left out. */
export const isDoneIn = (kind: KindId, chosen: Target | readonly Target[] | undefined): boolean => {
  const all = chosen === undefined ? [] : 'id' in chosen ? [chosen] : chosen;
  return all.length > 0 && all.every(target => target.completedKinds.includes(kind));
};
/** All start ticked except Default search engine and what every chosen target already brought over. */
export const startingKinds = (source: Source | undefined, chosen?: Target | readonly Target[]): KindId[] => kindsOf(source).map(kind => kind.id).filter(id => id !== 'searchEngine' && !isDoneIn(id, chosen));

export type DialogStep = 'browser' | 'profile' | 'data';
/** The dialog's steps for a choice: the browser list only from Others; the profile list only when the browser has several. */
export const dialogSteps = (fromOthers: boolean, browser: Browser | undefined): DialogStep[] => [...(fromOthers ? (['browser'] as const) : []), ...((browser?.targets.filter(target => target.kind === 'profile').length ?? 0) > 1 ? (['profile'] as const) : []), 'data'];

/** The targets a browser starts with ticked: every one with data left to bring, else its first. */
export const startingChoice = (browser: Browser | undefined): Target[] => {
  const open = browser?.targets.filter(target => !target.alreadyImported) ?? [];
  return open.length ? open : (browser?.targets.slice(0, 1) ?? []);
};

/** Where imported profiles' Spaces go by default: each in its own Space group when 2+ profiles are chosen or on an
 * existing install (Settings › General), and merged only for a single profile into a fresh onboarding install. */
export function defaultImportDestination(chosen: readonly Target[], isExistingInstall: boolean): 'merge' | 'group' {
  const profiles = chosen.filter(each => each.kind === 'profile' && !each.alreadyImported);
  if (!profiles.length) return 'merge';
  return isExistingInstall || profiles.length > 1 ? 'group' : 'merge';
}

/** Going on needs a ticked target with data left, and on the data step a ticked kind. */
export const canGoOn = (step: DialogStep, chosen: readonly Target[], chosenKinds: readonly KindId[]): boolean => chosen.some(target => !target.alreadyImported) && (step !== 'data' || chosenKinds.length > 0);

/** Whether a chosen profile keeps its bookmarks encrypted (current Chromium does), so reading them needs the Keychain. */
export const hasEncryptedBookmarks = (source: Source | undefined, chosen: readonly Target[]): boolean => chosen.some(target => source?.profiles?.some(profile => profile.id === target.profileId && profile.encryptedBookmarks) ?? false);

const formatList = (items: readonly string[]): string => {
  const language = uiLanguage() || 'en';
  try {
    return new Intl.ListFormat(language, {type: 'conjunction'}).format(items);
  } catch {
    return new Intl.ListFormat('en', {type: 'conjunction'}).format(items);
  }
};

/** The keychain explainer shows before an import that reads a Chromium browser's sign-ins, passwords or encrypted
 * bookmarks, off Windows. An export file, or Safari's own bookmarks, is read as it is, so macOS asks nothing. */
export function keychainExplainer(sourceId: string, sourceName: string, kinds: readonly KindId[], isWindows: boolean, encryptedBookmarks = false): {title: string; text: string} | undefined {
  const needs = [
    encryptedBookmarks && kinds.includes('bookmarks') ? t('your bookmarks') : undefined,
    kinds.includes('cookies') ? t('your site sign-ins') : undefined,
    kinds.includes('passwords') ? t('your passwords') : undefined,
  ].filter(part => part !== undefined);
  if (isWindows || !needs.length || ['firefox', 'zen'].includes(sourceId.toLowerCase()) || FILE_IMPORTS[sourceId.toLowerCase()]) return undefined;
  const storage = sourceId.toLowerCase() === 'helium' ? t('Helium Storage Key') : `${sourceName.replace(/^Google /, '')} Safe Storage`;
  return {title: t('macOS will ask about {1}', storage), text: t('macOS will ask to let Aux read {1}, so {2} come over.', storage, formatList(needs))};
}

/** The sources imported from a file the person exports first. Safari's file is either export it makes: File › Export ›
 * Bookmarks (an HTML file) or File › Export Browsing Data to File… (a ZIP); with `readsBookmarks` its bookmarks also come
 * over with no file, read where Safari keeps them (`direct` says so). */
export const FILE_IMPORTS: Record<string, {title: string; text: string; label: string; accepts: string; direct?: string}> = {
  [BOOKMARKS_FILE]: {title: t('Choose a bookmarks file'), text: t('Export your bookmarks from any browser as an HTML file, then choose that file here.'), label: t('Bookmarks HTML file'), accepts: '.html,.htm'},
  orion: {title: t('Export your Orion bookmarks first'), text: t('Export your bookmarks from Orion as an HTML file, then choose that file here.'), label: t('Orion bookmarks HTML file'), accepts: '.html,.htm'},
  safari: {
    title: t('Export your Safari data first'),
    text: t('In Safari, choose File › Export › Bookmarks…, or File › Export Browsing Data to File… to bring history and passwords too, then choose that file here.'),
    label: t('Safari bookmarks HTML or browsing data ZIP'),
    accepts: '.html,.htm,.zip',
    direct: t('Aux reads your Safari bookmarks straight from Safari. To bring history and passwords too, choose the ZIP from File › Export Browsing Data to File… in Safari.'),
  },
};
/** A chosen export file as the import takes it: its bytes, which the browser's API carries as binary. */
export type ImportFile = {fileName: string; data: ArrayBuffer};

/** Whether a file is a ZIP, by its first bytes (a local file header, or the end record of an empty archive). */
export const isZipFile = (file: ImportFile): boolean => {
  const [p, k, a, b] = new Uint8Array(file.data, 0, Math.min(4, file.data.byteLength));
  return p === 0x50 && k === 0x4b && ((a === 3 && b === 4) || (a === 5 && b === 6));
};
/** The name `startImport` reads a chosen file under: Safari's browsing data ZIP is `safariArchive`; every bookmarks HTML
 * file, Safari's included, is `bookmarksFile`. */
export const fileOption = (sourceId: string, file: ImportFile): 'safariArchive' | 'bookmarksFile' => (sourceId.toLowerCase() === 'safari' && isZipFile(file) ? 'safariArchive' : 'bookmarksFile');
/** Whether a file source still waits for its file: Safari with `readsBookmarks` can go on without one. */
export const waitsForFile = (source: Source | undefined, file: ImportFile | undefined): boolean => !!source?.requiresFileImport && !file && !source.readsBookmarks;
/** What a file source can bring with the file chosen: a bookmarks HTML file, or Safari read directly, brings bookmarks
 * alone; a browsing data ZIP, or any other source, what the source names. */
export const fileKinds = (source: Source | undefined, file: ImportFile | undefined): readonly KindId[] | undefined =>
  !source?.requiresFileImport || (file ? isZipFile(file) : !source.readsBookmarks) ? undefined : ['bookmarks'];
/** The chosen kinds the file chosen can bring. */
export const bringable = (kinds: readonly KindId[], source: Source | undefined, file: ImportFile | undefined): KindId[] => {
  const limit = fileKinds(source, file);
  return kinds.filter(kind => !limit || limit.includes(kind));
};
/** A line under the file field when the file chosen leaves wanted kinds behind: Safari's ZIP brings them. */
export function fileNote(wanted: readonly KindId[], source: Source | undefined, file: ImportFile | undefined): string | undefined {
  const left = wanted.filter(kind => !bringable(wanted, source, file).includes(kind));
  if (!left.length) return undefined;
  const words = formatList(left.map(kindWord));
  return file ? t('A bookmarks file brings bookmarks only. For {1} too, choose the ZIP from File › Export Browsing Data to File… in Safari.', words) : t('Without a file, only bookmarks come over. For {1} too, choose the ZIP from File › Export Browsing Data to File… in Safari.', words);
}

/** Bookmarks beyond the importer's limit. */
export const overLimitLine = (count: number): string | undefined => (count <= 0 ? undefined : count === 1 ? t('One bookmark past the 200,000 limit stayed behind.') : t('{1} bookmarks past the 200,000 limit stayed behind.', count.toLocaleString(uiLanguage() || 'en-US')));

/** A kind in a sentence: "history", "site sign-ins". */
function kindWord(kind: KindId): string {
  switch (kind) {
    case 'spaces': return t('spaces and pins');
    case 'bookmarks': return t('bookmarks');
    case 'history': return t('history');
    case 'tabs': return t('open tabs');
    case 'cookies': return t('site sign-ins');
    case 'extensions': return t('extensions');
    case 'passwords': return t('passwords');
    case 'searchEngine': return t('default search engine');
  }
}

/** A partial import says what stayed behind in plain words. */
export function stayedBehind(skipped: readonly KindId[]): string | undefined {
  if (!skipped.length) return undefined;
  return t('Imported everything except {1}.', formatList(skipped.map(kindWord)));
}

// ---- The native import (`chrome.auxBrowserImport`, import_service.cc)

/** A profile chosen for an import, with the kinds it already brought over (left out of its job). */
export type PendingProfile = {id: string; name: string; completedKinds?: KindId[]};
/** The import the progress page is to start, kept for it in the session's store: one browser, every profile of it that
 * was ticked, and the name of the export file chosen (its bytes stay in the page's memory). */
export type Pending = {sourceId: string; sourceName: string; dataKinds: KindId[]; destination: 'merge' | 'group'; sourceProfiles?: PendingProfile[]; fileName?: string};

/** What a chosen target becomes in the pending import. */
export const pendingProfile = (target: Target): PendingProfile => ({id: target.profileId!, name: target.description ?? target.label, ...(target.completedKinds.length ? {completedKinds: [...target.completedKinds]} : {})});

/** One `startImport` job: the importer takes one profile a job, so a pending import of several profiles is several jobs. */
export type Job = {profile?: PendingProfile; kinds: KindId[]};
/** The jobs a pending import runs, in order: one per profile with the chosen kinds it has not brought over yet (a profile
 * with none left is dropped); a source without profiles is one job. */
export const jobsOf = (pending: Pending): Job[] =>
  pending.sourceProfiles?.length
    ? pending.sourceProfiles.flatMap(profile => {
        const kinds = pending.dataKinds.filter(kind => !profile.completedKinds?.includes(kind));
        return kinds.length ? [{profile, kinds}] : [];
      })
    : [{kinds: [...pending.dataKinds]}];

/** What `startImport` is given for one job: the source and the job's profile, its kinds (the importer's own names; a list
 * is never empty, and leaving it out would bring everything), where a profile's Spaces go, and a file source's export
 * under the name its format takes. */
export const importOptions = (pending: Pending, job: Job, file?: ImportFile) => ({
  sourceId: pending.sourceId,
  ...(job.profile ? {sourceProfileId: job.profile.id} : {}),
  dataKinds: [...job.kinds],
  destination: pending.destination,
  ...(file && FILE_IMPORTS[pending.sourceId.toLowerCase()] ? {[fileOption(pending.sourceId, file)]: file} : {}),
});

/** An import job as `getImportProgress` gives it: how far along it is as a share of 1, the kind in hand while the importer
 * names one, and, once over, its failure in plain words, the kinds it skipped with the reason, and the bookmarks past the
 * importer's limit. */
export type Progress = {jobId?: string; sourceId?: string; state: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled'; progress?: number; currentDataKind?: string; errorMessage?: string; skippedDataKinds?: string[]; skippedMessage?: string; leftOutBookmarkCount?: number};
export const isUnderWay = (progress: Progress): boolean => progress.state === 'queued' || progress.state === 'running';
/** The kinds a finished import left behind, when it says so. */
export const skippedKinds = (progress: Progress): KindId[] => (progress.state === 'succeeded' ? (progress.skippedDataKinds ?? []).flatMap(skipped => KINDS.find(kind => kind.id === skipped)?.id ?? []) : []);

const POLL_MS = 500;
/** Starts an import and follows it to its end. `startImport` answers the job's id alone; the job is then read at once, and
 * every half second after. Each reading goes to `onProgress` as it comes, the first as soon as the job has its id;
 * following stops once `isCurrent` says the page has moved on. `ask` calls the importer by method name. */
export async function followImport(ask: <Reply>(method: 'startImport' | 'getImportProgress', parameter: unknown) => Promise<Reply>, options: object, onProgress: (progress: Progress) => void, isCurrent: () => boolean): Promise<Progress> {
  const {jobId} = await ask<{jobId: string}>('startImport', options);
  let now: Progress = {jobId, state: 'queued'};
  for (let reads = 0; isCurrent(); reads++) {
    onProgress(now);
    if (!isUnderWay(now)) break;
    if (reads) await new Promise(resolve => setTimeout(resolve, POLL_MS));
    now = await ask<Progress>('getImportProgress', jobId);
  }
  return now;
}

export type JobResult = {job: Job; progress: Progress};
/** Whether an import brought Spaces over: a job that asked for them finished without leaving them behind. */
export const broughtSpaces = (results: readonly JobResult[]): boolean => results.some(result => result.job.kinds.includes('spaces') && result.progress.state === 'succeeded' && !skippedKinds(result.progress).includes('spaces'));

/** A Space as `getOrganizationSettings` lists it: `icon` is an emoji or one of Aux's glyphs (`glyph:<name>`), `color` its theme's. */
export type SpaceRow = {id: string; name: string; icon?: string; order?: number; color?: string};
/** A Space's chip mark: its emoji, else a dot in its color (a glyph reads as the dot). */
export const spaceMark = (space: SpaceRow): {emoji: string} | {color: string | undefined} => (space.icon && !space.icon.startsWith('glyph:') ? {emoji: space.icon} : {color: space.color});
/** Runs the jobs one after another, each followed to its end (`followImport`), and stops at the first that does not
 * succeed. Each reading goes to `onProgress` with the job's place in `jobs`. A job the importer refuses to start ends as
 * failed, in `describe`'s words. Answers each job that ran, with how it ended. */
export async function followImports(ask: Parameters<typeof followImport>[0], pending: Pending, jobs: readonly Job[], file: ImportFile | undefined, onProgress: (progress: Progress, at: number) => void, isCurrent: () => boolean, describe: (error: unknown) => string): Promise<JobResult[]> {
  const results: JobResult[] = [];
  for (const [at, job] of jobs.entries()) {
    if (!isCurrent()) break;
    const progress = await followImport(ask, importOptions(pending, job, file), reading => onProgress(reading, at), isCurrent).catch((error: unknown): Progress => ({state: 'failed', errorMessage: describe(error)}));
    results.push({job, progress});
    if (progress.state !== 'succeeded') break;
  }
  return results;
}

/** How far a run of `count` jobs is, as a share of 1, while job `at` reads `progress`; nothing (a bar with no value) for a
 * lone job before it reports a share. */
export function overallProgress(progress: Progress, at: number, count: number): number | undefined {
  const share = progress.state === 'running' ? progress.progress : undefined;
  if (count <= 1) return share;
  return (at + (share ?? 0)) / count;
}

/** A line about one job, named by its profile when the import has several: "Work (2 of 2) · Bringing over history…". */
export function jobLine(line: string, job: Job | undefined, at: number, count: number, hasSeveral: boolean): string {
  if (!hasSeveral || !job?.profile || !line) return line;
  return count > 1 ? t('{1} ({2} of {3}) · {4}', job.profile.name, at + 1, count, line) : t('{1} · {2}', job.profile.name, line);
}

/** What stayed behind from one job, named by its profile when the import has several. */
export const jobStayedBehind = (result: JobResult, hasSeveral: boolean): string | undefined => {
  const line = stayedBehind(skippedKinds(result.progress));
  return line && hasSeveral && result.job.profile ? t('{1}: {2}', result.job.profile.name, line) : line;
};

/** The one status line while an import runs: the kind in hand once the importer names it. */
export function progressLine(progress: Progress): string {
  const kind = KINDS.find(each => each.id === progress.currentDataKind);
  if (progress.state === 'queued' || !kind) return t('Getting your browser data ready…');
  return t('Bringing over {1}…', kindWord(kind.id));
}
