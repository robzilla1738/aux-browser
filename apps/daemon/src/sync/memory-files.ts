import {lstatSync, readFileSync} from 'node:fs';
import path from 'node:path';
import {isCanonicalId} from '../../../../vendor/aux-daemon/stores/organizationSyncMerge.mjs';
import {portableFolderOf} from '../../../../vendor/aux-daemon/memory/spaces.mjs';
import type {OwnedFile} from './project-files.ts';

// Protected from legacy peers for the same reason as the Project projection.
export const SPACE_MEMORY_PREFIX = 'browser/agent-files/v1/memory/';
export type MemorySpaces = {home: string | null; folders: Record<string, string>};

/** Only the ownership map is read. Curation, profile bindings and other device state stay in their local store. */
export function readMemorySpaces(controlRoot: string): MemorySpaces {
  try {
    const {aux} = JSON.parse(readFileSync(path.join(controlRoot, 'memory-private', '.dream-state.json'), 'utf8'));
    const {home, folders} = aux?.spaces ?? {};
    const entries = Object.entries(folders ?? {}).filter(([id, folder]) => isCanonicalId(id) && typeof folder === 'string'
      && /^spaces\/[^./\\\u0000][^/\\\u0000]*$/.test(folder)) as [string, string][];
    return {home: isCanonicalId(home) ? home : null, folders: Object.fromEntries(entries)};
  } catch {
    return {home: null, folders: {}};
  }
}

const privatePage = (relative: string) => relative.startsWith('episodic/context-awareness-');
const publicPage = (relative: string) => relative.endsWith('.md') && !relative.startsWith('spaces/') && !privatePage(relative)
  && relative.split('/').every(part => part && !part.startsWith('.') && !/[\\\u0000]/.test(part));
const portableId = (folder: string) => folder.startsWith('space-') && isCanonicalId(folder.slice(6)) ? folder.slice(6) : undefined;

export function memoryProjection(taskRoot: string, {home, folders}: MemorySpaces) {
  const owners = new Map<string, string | null>();
  for (const [id, folder] of Object.entries(folders)) if (id !== home) owners.set(folder, owners.has(folder) ? null : id);
  const owner = (folder: string) => owners.has(folder) ? owners.get(folder) : portableId(folder.slice('spaces/'.length));
  const prefixFor = (id: string) => id === home ? '' : (folders[id] ?? portableFolderOf(id));
  return {
    home,
    stamp: JSON.stringify([home, [...owners].sort()]),
    legacy: (file: string) => file.startsWith('memory/') && !home && !file.startsWith('memory/spaces/') && publicPage(file.slice(7)),
    wirePath(file: string): string | undefined {
      const local = file.slice('memory/'.length);
      if (!local.startsWith('spaces/')) return publicPage(local) ? home ? `${SPACE_MEMORY_PREFIX}${home}/${local}` : file : undefined;
      const [, folder, ...parts] = local.split('/'), relative = parts.join('/'), id = folder && owner(`spaces/${folder}`);
      if (!home || !id || id === home || prefixFor(id) !== `spaces/${folder}` || !publicPage(relative)) return undefined;
      return `${SPACE_MEMORY_PREFIX}${id}/${relative}`;
    },
    location(file: string): OwnedFile | undefined {
      const [id, ...parts] = file.slice(SPACE_MEMORY_PREFIX.length).split('/'), relative = parts.join('/');
      if (!home || !isCanonicalId(id) || !publicPage(relative)) return undefined;
      const folder = prefixFor(id!);
      if (folder && owner(folder) !== id) return undefined;
      const directories = ['memory', ...folder ? folder.split('/') : [], ...parts.slice(0, -1)];
      let current = taskRoot;
      for (const directory of directories) {
        current = path.join(current, directory);
        const stat = lstatSync(current, {throwIfNoEntry: false});
        if (stat && !stat.isDirectory()) return undefined;
      }
      return {path: path.join(current, parts.at(-1)!), binding: `space:${id}:${folder}`};
    },
  };
}
