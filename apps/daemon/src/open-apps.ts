import {mkdir, readFile} from 'node:fs/promises';
import path from 'node:path';

export interface SpotlightResult {
  path: string;
  displayName?: string;
  contentType?: string;
  modifiedMs?: number;
}
export interface FsWatchEvent {
  path: string;
  eventId: string;
  flags: number;
  created: boolean;
  removed: boolean;
  modified: boolean;
  renamed: boolean;
  isFile: boolean;
  isDir: boolean;
  isSymlink: boolean;
  mustScanSubDirs: boolean;
  rootChanged: boolean;
  historyDone: boolean;
}
export interface FsWatchBatch {
  deviceUuid: string | null;
  lastEventId: string;
  mustRescan: boolean;
  historyDone: boolean;
  events: FsWatchEvent[];
}
export interface FsWatchOptions {
  sinceWhen?: string | bigint;
  expectedDeviceUuid?: string;
  latencyMs?: number;
  fileEvents?: boolean;
  noDefer?: boolean;
  watchRoot?: boolean;
  persistent?: boolean;
}
export interface FsWatcherHandle {
  paths: string[];
  deviceUuid: string | null;
  deviceUuidMismatch: boolean;
  resumed: boolean;
  stop(): void;
  flush(): void;
  currentEventId(): string;
}
export type WatchFs = (
  paths: string[],
  optionsOrCallback: FsWatchOptions | ((batch: FsWatchBatch) => void),
  callback?: (batch: FsWatchBatch) => void,
) => FsWatcherHandle;
export interface WatchCursor {
  eventId: string;
  deviceUuid: string | null;
}
export type MacUtilities = {
  run(command: string, input: string): string;
  mdQuery?(query: string, limit?: number, signalOrOptions?: AbortSignal | {signal?: AbortSignal}): Promise<SpotlightResult[]>;
  fileIcons?(paths: string[], size?: number): Promise<(string | null)[]>;
  watchFs?: WatchFs;
};
export type OpenApp = {appName: string; appPath: string; default?: true; iconDataUrl?: string};

const POSITIVE_EVENT_ID = /^[1-9][0-9]*$/;
export const isPositiveEventId = (value: unknown): value is string => typeof value === 'string' && POSITIVE_EVENT_ID.test(value);

export function maxEventId(a: string | undefined, b: string | undefined): string | undefined {
  if (!isPositiveEventId(a)) return isPositiveEventId(b) ? b : undefined;
  if (!isPositiveEventId(b)) return a;
  return BigInt(b) > BigInt(a) ? b : a;
}

export function parseWatchCursor(raw: unknown): WatchCursor | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const {eventId, deviceUuid} = raw as {eventId?: unknown; deviceUuid?: unknown};
  if (!isPositiveEventId(eventId)) return undefined;
  if (deviceUuid !== null && deviceUuid !== undefined && (typeof deviceUuid !== 'string' || !deviceUuid)) return undefined;
  return {eventId, deviceUuid: deviceUuid ?? null};
}

export function relativePosixPath(canonicalRoot: string, eventPath: string): string | undefined {
  const root = canonicalRoot.length > 1 && canonicalRoot.endsWith('/') ? canonicalRoot.slice(0, -1) : canonicalRoot;
  if (eventPath === root) return '';
  if (root === '/') return eventPath.startsWith('/') ? eventPath.slice(1) : undefined;
  return eventPath.startsWith(`${root}/`) ? eventPath.slice(root.length + 1) : undefined;
}

/** The host's native dedicated FSEvents watcher, or undefined outside Aux / before the addon exposes it. */
export function nativeWatchFs(utilities = macUtilities()): WatchFs | undefined {
  return typeof utilities?.watchFs === 'function' ? utilities.watchFs.bind(utilities) : undefined;
}

export const iconFolder = (controlHome: string) => path.join(controlHome, 'cache', 'preview-images');

export function macUtilities(): MacUtilities | undefined {
  const linked = (process as unknown as {_linkedBinding?: (name: string) => MacUtilities})._linkedBinding;
  try {
    const utilities = linked?.call(process, 'aux_macos_utilities_builtin');
    return typeof utilities?.run === 'function' ? utilities : undefined;
  } catch {
    return undefined;
  }
}

type Row = {appName?: unknown; appPath?: unknown; default?: unknown; iconPath?: unknown};

/** The helper's application icons, using the same bounded output cache as file previews. */
export async function appIcons(bundleIds: string[], controlHome: string, trim: (folder: string) => Promise<unknown>, utilities = macUtilities()): Promise<Record<string, string | null>> {
  if (!utilities || !bundleIds.length) return Object.fromEntries(bundleIds.map(id => [id, null]));
  const iconDirectory = iconFolder(controlHome);
  await mkdir(iconDirectory, {recursive: true});
  const answer = JSON.parse(utilities.run('app-icons', JSON.stringify({bundleIds, iconDirectory}))) as {icons?: Record<string, string>; error?: string};
  if (answer.error) throw new Error(answer.error);
  const icons = await Promise.all(bundleIds.map(async id => {
    const file = answer.icons?.[id];
    const bytes = file ? await readFile(file) : undefined;
    return [id, bytes ? `data:image/png;base64,${bytes.toString('base64')}` : null];
  }));
  await trim(iconDirectory);
  return Object.fromEntries(icons);
}

/** The apps for `file` as the utilities list them, with no icons asked for. */
function appRows(file: string, utilities: MacUtilities, iconDirectory?: string): Row[] {
  const answer = JSON.parse(utilities.run('list-open-apps', JSON.stringify({filePath: file, ...iconDirectory ? {iconDirectory} : {}}))) as {apps?: Row[]; error?: string};
  if (answer.error) throw new Error(answer.error);
  return answer.apps ?? [];
}

/** Whether macOS lists the app at `appPath` for `file` ("Open with", which offers only those): asked without drawing or
 * reading an icon. */
export const opensWith = (file: string, appPath: string, utilities = macUtilities()): boolean => !!utilities && appRows(file, utilities).some(row => row.appPath === appPath);

/** The apps for `file`, in the utilities' order (the default first). `trim(folder)` runs once any icon was read. */
export async function listOpenApps(file: string, controlHome: string, trim: (folder: string) => Promise<unknown>, utilities = macUtilities()): Promise<OpenApp[]> {
  if (!utilities) return [];
  const iconDirectory = iconFolder(controlHome);
  await mkdir(iconDirectory, {recursive: true});
  let isIconRead = false;
  const apps = await Promise.all(appRows(file, utilities, iconDirectory).filter(row => typeof row.appName === 'string' && row.appName && typeof row.appPath === 'string' && row.appPath).map(async row => {
    const icon = typeof row.iconPath === 'string' ? await readFile(row.iconPath).catch(() => undefined) : undefined;
    isIconRead ||= !!icon;
    return {appName: row.appName as string, appPath: row.appPath as string, ...row.default === true && {default: true as const},
      ...icon && {iconDataUrl: `data:image/png;base64,${icon.toString('base64')}`}};
  }));
  // The cache's upkeep never costs the menu its answer.
  if (isIconRead) await trim(iconDirectory).catch(() => undefined);
  return apps;
}
