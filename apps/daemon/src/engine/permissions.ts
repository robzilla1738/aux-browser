import {readFileSync, realpathSync, statSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {isHostIdentity} from '../ssh/identity.ts';

export type AccessMode = 'read-only' | 'guard' | 'full-access';
export type Verdict = 'allow' | 'deny' | 'ask';
type Matcher = {$: 'eq'; value: unknown} | {$: 'regex'; value: string};
export type Rule = {type: 'tool'; tool: string; args?: Record<string, Matcher>} | {type: 'browser'; action: 'read' | 'modify' | 'download'; url?: string} | {type: 'network'; url: string};
export interface PermissionConfig {
  rules?: {allow?: Rule[]; approved?: Rule[]; deny?: Rule[]; ask?: Rule[]; default?: Verdict};
  files?: {readableRoots?: string[]; writableRoots?: string[]; outsideRead?: 'deny' | 'ask'; outsideWrite?: 'deny' | 'ask'};
  sandbox?: {enabled?: boolean};
}
export interface EffectivePermission extends PermissionConfig {
  rules: {allow: Rule[]; approved: Rule[]; deny: Rule[]; ask: Rule[]; default: Verdict};
  files: {readableRoots: string[]; writableRoots: string[]; outsideRead: 'deny' | 'ask'; outsideWrite: 'deny' | 'ask'};
  sandbox: {enabled: boolean};
  /** Paths no rule and no mode can open, not even full access. */
  deniedPaths: string[];
  /** Folders whose files Aux later loads as instructions (the account's skills). A write there is allowed only by a root
   * inside the folder, which is a grant the person gave: never by the folder itself or a root above it. None in full access. */
  guardedPaths: string[];
}

export type PermissionRequest = {type: 'file'; path: string; mode: 'read' | 'write'} | {type: 'tool'; tool: string; args?: unknown} | {type: 'browser'; action: string; url?: string} | {type: 'network'; url: string};

export const planning = (chat: {toolState?: unknown}): boolean => (chat.toolState as {plan?: unknown} | null | undefined)?.plan === true;
/** The access a chat works under now: Read only's while it plans, whatever its own mode, which it goes back to after. */
export const accessOf = (chat: {permissionMode?: string | null; toolState?: unknown}): AccessMode => planning(chat) ? 'read-only' : (chat.permissionMode ?? 'guard') as AccessMode;

const unique = <T>(items: T[]) => [...new Map(items.map(item => [JSON.stringify(item), item])).values()];
// A folder on an SSH host stays its key (ssh/identity.ts): the toolset of a chat on that host reads it as the host's path,
// and nothing on this Mac reads it as a folder here.
const resolved = (item: string) => isHostIdentity(item) ? item : path.resolve(item);
const roots = (items: string[] = []) => unique(items.map(resolved));
const inside = (root: string, target: string) => {
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
};
/** A path's real location; one that does not exist yet is resolved from its nearest existing ancestor. */
export function realPath(target: string): string {
  const rest: string[] = [];
  for (let existing = path.resolve(target); ; rest.unshift(path.basename(existing)), existing = path.dirname(existing)) {
    try {
      return path.join(realpathSync(existing), ...rest);
    } catch {
      if (path.dirname(existing) === existing) return path.resolve(target);
    }
  }
}
const fold = (value: string) => process.platform === 'darwin' ? value.toLowerCase() : value;
/** `*` stands for any run of characters; everything else is literal. */
export const globMatches = (glob: string, value: string) => new RegExp(`^${glob.split('*').map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`).test(value);

/** Two configs as one: rule lists joined without repeats, roots joined as absolute paths without repeats, and the single
 * values taken from the second where it has them. */
export function mergePermissionConfig(first: PermissionConfig = {}, second: PermissionConfig = {}): PermissionConfig {
  const list = (key: 'allow' | 'approved' | 'deny' | 'ask') => unique([...first.rules?.[key] ?? [], ...second.rules?.[key] ?? []]);
  const single = <T>(a: T | undefined, b: T | undefined) => b ?? a;
  const defaultVerdict = single(first.rules?.default, second.rules?.default), outsideRead = single(first.files?.outsideRead, second.files?.outsideRead);
  const outsideWrite = single(first.files?.outsideWrite, second.files?.outsideWrite), enabled = single(first.sandbox?.enabled, second.sandbox?.enabled);
  return {
    rules: {allow: list('allow'), approved: list('approved'), deny: list('deny'), ask: list('ask'), ...(defaultVerdict ? {default: defaultVerdict} : {})},
    files: {readableRoots: roots([...first.files?.readableRoots ?? [], ...second.files?.readableRoots ?? []]), writableRoots: roots([...first.files?.writableRoots ?? [], ...second.files?.writableRoots ?? []]),
      ...(outsideRead ? {outsideRead} : {}), ...(outsideWrite ? {outsideWrite} : {})},
    ...(enabled === undefined ? {} : {sandbox: {enabled}}),
  };
}

export interface PermissionPlaces {
  controlHome: string;
  taskHome: string;
  /** The person's home folder, for Downloads and Documents: the process's, read with each permission, when not given. */
  userHome?: string;
}

/** The git folders a checkout keeps outside itself: a linked worktree's (`.git` is a file naming it) and its repository's
 * common one, or a submodule's under its parent's `.git/modules`. Git writes them on every commit, so a chat that may write
 * the checkout may write them, as a chat in a main checkout writes its own `.git`. None for a plain checkout or no repository. */
export function gitFoldersOf(folder: string): string[] {
  try {
    const dotGit = path.join(folder, '.git');
    if (!statSync(dotGit, {throwIfNoEntry: false})?.isFile()) return [];
    const named = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, 'utf8'))?.[1]?.trim();
    if (!named) return [];
    const gitDir = path.resolve(folder, named);
    const common = (() => { try { return path.resolve(gitDir, readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim()); } catch { return undefined; } })();
    return common && common !== gitDir ? [gitDir, common] : [gitDir];
  } catch {
    return [];
  }
}

export function createPermissions({controlHome, taskHome, userHome: givenHome}: PermissionPlaces) {
  const runtime = path.join(taskHome, 'runtime'), accountRoot = (accountId: number) => path.join(taskHome, 'u', String(accountId));

  /** The base permission of an access mode for a working folder, the chat's folder and any extra working folders. */
  /** `account` is the account's id or its task root (Aux's chat store passes the root). */
  function permissionForMode(mode: AccessMode, workingFolder: string, chatFolder: string, account: number | string, extraFolders: string[] = []): PermissionConfig {
    const working = [workingFolder, chatFolder, ...extraFolders].map(resolved);
    account = typeof account === 'string' ? account : accountRoot(account);
    const userHome = givenHome ?? os.homedir();
    for (const folder of working) if (!isHostIdentity(folder) && inside(realPath(controlHome), realPath(folder))) throw Error('A working folder may not be inside Aux\'s own storage.');
    const rules = {allow: [] as Rule[], deny: [] as Rule[], ask: [] as Rule[], default: 'allow' as const}, sandbox = {enabled: true};
    if (mode === 'full-access') return {rules: {...rules, allow: [{type: 'tool', tool: '*'}]}, files: {readableRoots: ['/', runtime], writableRoots: ['/', runtime], outsideRead: 'deny', outsideWrite: 'deny'}, sandbox};
    if (mode === 'read-only') return {rules, files: {readableRoots: roots([account, path.join(userHome, 'Downloads'), ...working, runtime]), writableRoots: [], outsideRead: 'ask', outsideWrite: 'deny'}, sandbox};
    const shared = [path.join(userHome, 'Downloads'), path.join(userHome, 'Documents'), ...working, runtime];
    return {rules, files: {readableRoots: roots([account, ...shared]), writableRoots: roots([path.join(account, 'memory'), path.join(account, 'skills'), ...shared]), outsideRead: 'ask', outsideWrite: 'ask'}, sandbox};
  }

  /** A chat's effective permission: the account's setting and the chat's own config, narrowed or widened by its mode,
   * with the denied paths attached. `accountRoot` is the account's task root. */
  function resolvePermission({accountRoot: account, permissionMode, accountPermission, sessionPermission}: {accountRoot: string; permissionMode: AccessMode; accountPermission?: PermissionConfig | undefined; sessionPermission?: PermissionConfig | undefined}): EffectivePermission {
    const fallback: PermissionConfig = {files: {readableRoots: [account], writableRoots: [account], outsideRead: 'ask', outsideWrite: 'ask'}};
    const merged = sessionPermission ? mergePermissionConfig(accountPermission ?? {}, sessionPermission) : mergePermissionConfig(fallback, {});
    const given = merged.files?.writableRoots ?? [], skills = path.join(account, 'skills'), full = permissionMode === 'full-access';
    // A writable checkout brings the git folders it keeps elsewhere (a New branch worktree's), so its commits work in the sandbox.
    const writable = full ? given : roots([...given, ...given.flatMap(gitFoldersOf)]);
    return {
      rules: {allow: merged.rules?.allow ?? [], approved: merged.rules?.approved ?? [], deny: merged.rules?.deny ?? [], ask: merged.rules?.ask ?? [], default: merged.rules?.default ?? 'allow'},
      files: {
        readableRoots: roots([...merged.files?.readableRoots ?? [], ...(merged.files?.readableRoots ?? []).flatMap(gitFoldersOf), account, runtime]),
        // Read-only keeps only a routine's own memory folder writable; the other modes can always write memory and the runtime folder.
        // Outside full access the skills folder is never a root itself, though the guard base a chat stores names it: a skill is
        // written with a card (`guardedPaths`).
        writableRoots: permissionMode === 'read-only' ? writable.filter(root => inside(path.join(account, 'memory', 'routines'), root) && root !== path.join(account, 'memory', 'routines'))
          : roots([...writable, runtime, path.join(account, 'memory')]).filter(root => full || root !== skills),
        outsideRead: merged.files?.outsideRead ?? 'ask', outsideWrite: merged.files?.outsideWrite ?? 'ask',
      },
      sandbox: {enabled: accountPermission?.sandbox?.enabled ?? merged.sandbox?.enabled ?? true},
      deniedPaths: [controlHome, path.join(account, 'credentials.json'), path.join(account, 'models.json'), path.join(controlHome, 'accounts.json'), path.join(controlHome, 'backups', 'accounts')],
      guardedPaths: full ? [] : [skills],
    };
  }

  return {permissionForMode, resolvePermission, mergePermissionConfig, hasPermission, accountRoot};
}

const argumentMatches = (matcher: Matcher, value: unknown) => matcher.$ === 'eq' ? JSON.stringify(value) === JSON.stringify(matcher.value) : typeof value === 'string' && new RegExp(matcher.value).test(value);
function urlMatches(glob: string, url: string | undefined): boolean {
  if (url === undefined) return false;
  const candidates = [url];
  try {
    const parsed = new URL(url);
    candidates.push(parsed.hostname, parsed.host, parsed.origin);
  } catch {
    // Not a URL: only the text itself is tried.
  }
  return candidates.some(candidate => globMatches(glob, candidate));
}
function ruleMatches(rule: Rule, request: Exclude<PermissionRequest, {type: 'file'}>): boolean {
  if (rule.type !== request.type) return false;
  if (rule.type === 'tool' && request.type === 'tool') {
    return globMatches(rule.tool, request.tool) && Object.entries(rule.args ?? {}).every(([field, matcher]) => argumentMatches(matcher, (request.args as Record<string, unknown> | undefined)?.[field]));
  }
  if (rule.type === 'browser' && request.type === 'browser') return rule.action === request.action && (rule.url === undefined || urlMatches(rule.url, request.url));
  return rule.type === 'network' && request.type === 'network' && urlMatches(rule.url, request.url);
}

/** The decision for one request. A file: denied under a denied path, allowed under a root for that mode (a write under a
 * guarded folder only under a root inside that folder), else the mode's outside value. Anything else, first match wins: a
 * deny rule, an approved rule, an ask rule, an allow rule, the default. */
export function hasPermission(permission: EffectivePermission, request: PermissionRequest): Verdict {
  if (request.type === 'file') {
    const target = fold(realPath(request.path));
    if (permission.deniedPaths.some(denied => inside(fold(realPath(denied)), target))) return 'deny';
    const allowed = (request.mode === 'read' ? permission.files.readableRoots : permission.files.writableRoots).filter(root => !isHostIdentity(root)).map(root => fold(realPath(root)));
    const guarded = request.mode === 'write' ? permission.guardedPaths.map(folder => fold(realPath(folder))).find(folder => inside(folder, target)) : undefined;
    if (allowed.some(root => inside(root, target) && (!guarded || (root !== guarded && inside(guarded, root))))) return 'allow';
    return request.mode === 'read' ? permission.files.outsideRead : permission.files.outsideWrite;
  }
  const matches = (rules: Rule[]) => rules.some(rule => ruleMatches(rule, request));
  if (matches(permission.rules.deny)) return 'deny';
  if (matches(permission.rules.approved)) return 'allow';
  if (matches(permission.rules.ask)) return 'ask';
  if (matches(permission.rules.allow)) return 'allow';
  return permission.rules.default;
}

export const COMPACTION_PERCENT = 85, COMPACTION_FLOOR_TOKENS = 40_960, COMPACTION_CEILING_PERCENT = 95;
export function compactionThreshold(contextWindow: number, wanted = contextWindow * COMPACTION_PERCENT / 100): number {
  if (!(contextWindow > 0)) return Infinity;
  return Math.min(Math.floor(contextWindow * COMPACTION_CEILING_PERCENT / 100), Math.max(Math.min(Math.floor(contextWindow * COMPACTION_PERCENT / 100), COMPACTION_FLOOR_TOKENS), Math.floor(wanted)));
}
/** The threshold for a model under the account's settings: its size for that model, else its percentage, else 85%. */
export function resolveCompactionThreshold(settings: {thresholdPercent?: number; modelThresholdTokens?: Record<string, number>}, model: {provider: string; id: string; contextWindow: number}): number {
  const own = settings.modelThresholdTokens?.[`${model.provider}/${model.id}`];
  return compactionThreshold(model.contextWindow, own ?? model.contextWindow * (settings.thresholdPercent ?? COMPACTION_PERCENT) / 100);
}
