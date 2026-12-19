// Settings → Permissions: access defaults, sandbox, file roots, tool rules, and saved approval grants. No DOM.
import type {PageDefinition} from '../search.ts';
import {t} from '../../strings/t.ts';
export {asksBeforeActing, FINAL_CONFIRM_KEY, REMEMBER_MODE_KEY} from '../../chat/composer/access.ts';

export const PERMISSIONS: PageDefinition = {
  page: 'permissions',
  title: t('Permissions'),
  terms: ['sandbox', 'allow', 'deny', 'ask', 'access', 'rules', 'approval', 'safety'],
  sections: [
    {
      title: t('Access'),
      fields: [
        {title: t('Access'), description: t('What agents may read and change in a new chat.')},
        {title: t('Actions'), description: t('Whether agents ask before they send, pay, delete or submit anything.')},
        {title: t('Remember last choice'), description: t('New chats start with the access you last picked in a chat.')},
      ],
    },
    {title: t('Sandbox'), fields: [{title: t('Enable sandbox'), description: t('The sandbox restricts Aux commands to the files and folders you permit.')}]},
    {title: t('File permissions'), fields: [{title: t('Can view')}, {title: t('Can edit')}]},
    {title: t('Tool permissions'), fields: [{title: t('Allow')}, {title: t('Ask')}, {title: t('Deny')}]},
    {
      title: t('Don’t ask again'),
      terms: ['do not ask again', 'approved', 'grants', 'sites', 'apps'],
      fields: [],
    },
    {
      title: t('Commands in Projects'),
      terms: ['do not ask again', 'command', 'shell', 'bash', 'exact', 'project'],
      fields: [{title: t('Commands in Projects'), description: t('Exact commands you chose not to be asked about again. In Auto they run without asking in every chat of their Project.')}],
    },
    {
      title: t('Allowed in a chat'),
      terms: ['always', 'session', 'grants', 'cli'],
      fields: [{title: t('Actions a chat repeats without asking'), description: t('When you pick Always for this chat, that action runs again in the chat without asking until Aux quits. Remove one and the agent asks again.')}],
    },
  ],
};

export const ACCESS_MODES = [
  {value: 'read-only', label: t('Read only'), description: t('File access is limited to the folder for this task.')},
  {value: 'guard', label: t('Auto'), description: t('Allows Documents, Downloads, and the task folder. Aux asks before using other folders.')},
  {value: 'full-access', label: t('Full access'), description: t('Can read and write anywhere on this computer.')},
] as const;

export const ACTION_CHOICES = [
  {value: 'true', label: t('Ask before acting'), description: t('Aux asks before it sends, pays, deletes or submits anything.')},
  {value: 'false', label: t('Act without asking'), description: t('Aux goes ahead without stopping to ask.')},
] as const;

export type Rule = {type: 'tool'; tool: string} | {type: 'browser'; action: string; url?: string} | {type: 'network'; url: string};
export type RuleList = 'allow' | 'ask' | 'deny';
export type Permission = {
  sandbox?: {enabled?: boolean};
  files?: {readableRoots?: string[]; writableRoots?: string[]; outsideRead?: string; outsideWrite?: string};
  rules?: Partial<Record<RuleList, Rule[]>> & {approved?: unknown[]; default?: string};
};

export const RULE_LISTS = [
  {list: 'allow', name: t('Allow'), meaning: t('Run without confirmation.')},
  {list: 'ask', name: t('Ask'), meaning: t('Ask before running.')},
  {list: 'deny', name: t('Deny'), meaning: t('Reject before execution.')},
] as const;

/** A rule's text: the tool's name; a browser action and its address; or an address. */
export const ruleText = (rule: Rule): string => (rule.type === 'tool' ? rule.tool : rule.type === 'browser' ? [rule.action, rule.url].filter(Boolean).join(' ') : rule.url);

export type RootList = 'readableRoots' | 'writableRoots';
/** Each change is merged into the value as it was read: every part the change does not set is kept. */
export const withSandbox = (permission: Permission, enabled: boolean): Permission => ({...permission, sandbox: {...permission.sandbox, enabled}});
export const withRoot = (permission: Permission, list: RootList, path: string): Permission => ((permission.files?.[list] ?? []).includes(path) ? permission : {...permission, files: {...permission.files, [list]: [...(permission.files?.[list] ?? []), path]}});
export const withoutRoot = (permission: Permission, list: RootList, path: string): Permission => ({...permission, files: {...permission.files, [list]: (permission.files?.[list] ?? []).filter(each => each !== path)}});

/** A typed rule is a tool rule; a blank one is none. */
export function withRule(permission: Permission, list: RuleList, typed: string): Permission {
  const tool = typed.trim();
  return tool ? {...permission, rules: {...permission.rules, [list]: [...(permission.rules?.[list] ?? []), {type: 'tool', tool}]}} : permission;
}
export const withoutRule = (permission: Permission, list: RuleList, at: number): Permission => ({...permission, rules: {...permission.rules, [list]: (permission.rules?.[list] ?? []).filter((_, index) => index !== at)}});

/** "Do not ask again on <site or app>" (computer/grants.mjs): an approved rule `{type: 'tool', tool, args: {risk, site}}`. */
type SiteGrant = {type: 'tool'; tool: string; args: {risk: {$: 'eq'; value: string}; site: {$: 'eq'; value: string}}};
const isSiteGrant = (rule: unknown): rule is SiteGrant => {
  const args = (rule as {args?: Record<string, {$?: string; value?: unknown}>} | undefined)?.args;
  return (rule as {type?: string})?.type === 'tool' && !!args && Object.keys(args).length === 2 && args.risk?.$ === 'eq' && typeof args.risk.value === 'string'
    && args.site?.$ === 'eq' && typeof args.site.value === 'string';
};
const siteName = (site: string) => { try { return new URL(site).host || site; } catch { return site; } };

/** The account's "Do not ask again" grants as the person reads them: the site or app, what it covers, and its place in the approved list. */
export const siteGrants = (permission: Permission): {at: number; site: string; what: string}[] => (permission.rules?.approved ?? []).flatMap((rule, at) => {
  if (!isSiteGrant(rule)) return [];
  return [{at, site: siteName(rule.args.site.value), what: rule.args.risk.value === 'credential' ? t('Passwords') : t('Sends, deletes and payments')}];
});
/** "Do not ask again for <command> in <Project>" (daemon agent/approvals.ts `exactCommandRule`): an approved rule
 * `{type: 'tool', tool: 'bash', args: {command, project, outsideSandbox?}}`, each `{$: 'eq', value}`. */
const exactOf = (rule: unknown): {command: string; project: string; outside: boolean} | undefined => {
  const {type, tool, args = {}} = (rule ?? {}) as {type?: unknown; tool?: unknown; args?: Record<string, {$?: unknown; value?: unknown}>};
  const {command, project, outsideSandbox, ...other} = args;
  if (type !== 'tool' || tool !== 'bash' || Object.keys(other).length || command?.$ !== 'eq' || typeof command.value !== 'string') return undefined;
  if (project?.$ !== 'eq' || typeof project.value !== 'string' || (outsideSandbox && (outsideSandbox.$ !== 'eq' || outsideSandbox.value !== true))) return undefined;
  return {command: command.value, project: project.value, outside: !!outsideSandbox};
};
export type ProjectCommands = {projectId: string; name: string; commands: {at: number; command: string; outside: boolean}[]};
/** The account's exact commands by Project, named as `names` has them (a Project no longer there by its own words). */
export function projectCommands(permission: Permission, names: ReadonlyMap<string, string>): ProjectCommands[] {
  const projects = new Map<string, ProjectCommands>();
  (permission.rules?.approved ?? []).forEach((rule, at) => {
    const kept = exactOf(rule);
    if (!kept) return;
    const project = projects.get(kept.project) ?? {projectId: kept.project, name: names.get(kept.project) ?? t('A removed Project'), commands: []};
    project.commands.push({at, command: kept.command, outside: kept.outside});
    projects.set(kept.project, project);
  });
  return [...projects.values()].sort((one, other) => one.name.localeCompare(other.name));
}
export const withoutApproved = (permission: Permission, at: number): Permission => ({...permission, rules: {...permission.rules, approved: (permission.rules?.approved ?? []).filter((_, index) => index !== at)}});

export const FOLDER_TITLES: Record<RootList, string> = {readableRoots: t('Choose a folder the project can open'), writableRoots: t('Choose a folder the project can change')};

/** What the folder chooser's answer means: a folder, nothing, or a toast. */
export function pickedFolder(reply: {status?: string; path?: string} | undefined): {path: string} | {toast: string} | undefined {
  if (reply?.status === 'cancelled') return undefined;
  return (reply?.status === 'selected' || reply?.status === 'ok') && reply.path ? {path: reply.path} : {toast: t('Folder picker is not available on this device.')};
}

// ---- Actions a chat repeats without asking (Aux's own block)

export type Grant = {id: string; sessionId: string; title?: string; kind: string; what?: string; product: string; cwd?: string};
const GRANT_KINDS: Record<string, string> = {command: t('Runs'), write: t('Changes'), read: t('Reads'), fetch: t('Opens'), tool: t('Uses')};
export const grantLine = (grant: Grant): string => {
  const action = GRANT_KINDS[grant.kind] ?? t('Uses');
  return grant.cwd ? t('{1} · {2} in {3}', grant.product, action, grant.cwd) : `${grant.product} · ${action}`;
};

export function grantsByChat(grants: readonly Grant[]): {sessionId: string; title: string; grants: Grant[]}[] {
  const chats: {sessionId: string; title: string; grants: Grant[]}[] = [];
  for (const grant of grants) {
    const chat = chats.find(each => each.sessionId === grant.sessionId);
    if (chat) chat.grants.push(grant);
    else chats.push({sessionId: grant.sessionId, title: grant.title || t('Untitled chat'), grants: [grant]});
  }
  return chats;
}
