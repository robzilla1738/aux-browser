// A folder on an SSH host as Aux keys it: `ssh://<host id><absolute path on the host>`, with the
// saved host's id percent-encoded and the path as the host spells it. It is never an absolute path on this Mac, so a
// Project or chat on a host can't be taken for a folder here, whatever the two are called; only the host's own tools,
// given the path through `hostPathOf`, work in it.
import path from 'node:path';

const SCHEME = 'ssh://';

/** The key of `folder` (an absolute path) on the saved host `hostId`. */
export function hostIdentity(hostId: string, folder: string): string {
  if (!path.posix.isAbsolute(folder)) throw new Error(`A folder on an SSH host must be an absolute path: ${folder}`);
  const normal = path.posix.normalize(folder);
  return `${SCHEME}${encodeURIComponent(hostId)}${normal.length > 1 ? normal.replace(/\/+$/, '') : normal}`;
}

/** The host and its folder a key names, or undefined for anything else (a folder on this Mac). */
export function parseHostIdentity(value: unknown): {hostId: string; folder: string} | undefined {
  if (typeof value !== 'string' || !value.startsWith(SCHEME)) return undefined;
  const slash = value.indexOf('/', SCHEME.length);
  if (slash <= SCHEME.length) return undefined;
  try {
    return {hostId: decodeURIComponent(value.slice(SCHEME.length, slash)), folder: value.slice(slash)};
  } catch {
    return undefined;
  }
}

export const isHostIdentity = (value: unknown): value is string => parseHostIdentity(value) !== undefined;

/** The path on its host a key names, for the tools working there; a folder on this Mac is returned as it is. */
export function hostPathOf(value: string): string {
  return parseHostIdentity(value)?.folder ?? value;
}

/** Where a chat on `workspace`'s host works there: the folder its own key names on that host, else the workspace's. */
export function hostFolderOf(workspace: {hostId: string; folder: string}, cwd: unknown): string {
  const key = parseHostIdentity(cwd);
  return key?.hostId === workspace.hostId ? key.folder : workspace.folder;
}
