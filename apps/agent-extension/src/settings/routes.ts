import type {Experiments} from '../platform/experiments.ts';
import {t} from '../strings/t.ts';

export type Address = {page: string; query: URLSearchParams};

/** Old page addresses that permanently redirect to their new home, preserving query parameters. */
const MOVED_PAGES: Readonly<Record<string, string>> = {
  experimental: 'experiments',
  'experimental/detect-tools': 'experiments/detect-tools',
  'memories/context-awareness': 'experiments/context-awareness',
};

type MovedField = {page: string; focusField?: string};
const movedFields = (entries: readonly (readonly [fromPage: string, fields: readonly string[], to: MovedField])[]): ReadonlyMap<string, MovedField> =>
  new Map(entries.flatMap(([fromPage, fields, to]) => fields.map(field => [`${fromPage}\0${field.toLowerCase()}`, to] as const)));

/** Old `?focusField=` deep links whose row or section moved to another page (or was renamed). */
const MOVED_FIELDS: ReadonlyMap<string, MovedField> = movedFields([
  ['general', ['Preferences'], {page: 'general', focusField: 'Search & tabs'}],
  ['general', ['Developer mode', 'Extensions'], {page: 'developers'}],
  ['agents', ['Permissions'], {page: 'permissions', focusField: 'Access'}],
  [
    'agents',
    [
      'Access', 'Actions', 'Remember last choice',
      'Sandbox', 'Enable sandbox', 'File permissions', 'Can view', 'Can edit',
      'Tool permissions', 'Allow', 'Ask', 'Deny',
      'Don’t ask again', "Don't ask again", 'Allowed in a chat', 'Actions a chat repeats without asking',
    ],
    {page: 'permissions'},
  ],
  [
    'agents',
    [
      'Computer Use', 'Background browsing', 'Clean up agent tabs', 'Work in Mac apps',
      'macOS permissions', 'Allowed apps', 'When an agent needs you', 'Animate clicks', 'Messages access',
    ],
    {page: 'computer-use'},
  ],
  ['agents', ['Agent runtime', 'Current version'], {page: 'developers'}],
  ['agents', ['Voice', 'Read aloud voice', 'Playback speed', 'Skip code blocks', 'Recording mode', 'Local Whisper', 'Strip filler words', 'Spoken self-corrections'], {page: 'voice'}],
  ['memories/settings', ['Playbooks', 'Teach a fast action'], {page: 'experiments/playbooks'}],
  ['developers', ['Custom project tools', 'Workspace', 'Trust project tools'], {page: 'plugins/skills'}],
  ['developers', ['Coding CLI MCP servers', 'Sync MCP servers across coding CLIs'], {page: 'plugins/mcps'}],
  ['developers', ['Skill & MCP'], {page: 'developers', focusField: 'Aux for other agents'}],
]);

function redirectMoved(accountId: string, page: string, query: URLSearchParams, search: string): {redirect: string} | undefined {
  const movedPage = MOVED_PAGES[page];
  if (movedPage) {
    const to = hashOf(accountId, movedPage);
    return {redirect: search ? `${to}?${search}` : to};
  }
  const focus = query.get('focusField')?.trim();
  if (!focus) return undefined;
  const movedField = MOVED_FIELDS.get(`${page}\0${focus.toLowerCase()}`);
  if (!movedField) return undefined;
  if (movedField.focusField) {
    const next = new URLSearchParams(query);
    next.set('focusField', movedField.focusField);
    return {redirect: `${hashOf(accountId, movedField.page)}?${next.toString()}`};
  }
  const to = hashOf(accountId, movedField.page);
  return {redirect: search ? `${to}?${search}` : to};
}

/** The page a hash names, or where it redirects to. `#/settings/x` is `x` under the current account; no page is General. */
export function addressOf(hash: string, accountId: string): Address | {redirect: string} {
  const [path = '', search = ''] = hash.replace(/^#/, '').split('?');
  const parts = path.split('/').filter(Boolean);
  const query = new URLSearchParams(search);
  const withQuery = (to: string) => ({redirect: search ? `${to}?${search}` : to});
  if (parts[0] === 'settings') {
    const page = parts.slice(1).join('/') || 'general';
    return redirectMoved(accountId, page, query, search) ?? withQuery(hashOf(accountId, page));
  }
  // Notification Use sits beside Settings in the address and inside it on screen.
  if (parts[0] === 'u' && parts[2] === 'inbox') return {page: 'inbox', query};
  // Site Panel's legacy Content filters link omitted `/settings/` (`#/u/<id>/privacy`).
  if (parts[0] === 'u' && parts.length === 3 && parts[2] === 'privacy') return withQuery(hashOf(parts[1]!, 'privacy'));
  // A routine's address outside Settings goes to its Settings address, which then finds where it belongs.
  if (parts[0] === 'u' && parts[2] === 'routines') return {redirect: hashOf(parts[1]!, parts[3] ? `routines/${parts[3]}` : 'routines')};
  // Memory's own address opens the page it names: a history entry, a file, else the overview.
  if (parts[0] === 'u' && parts[2] === 'settings' && parts.length === 4 && parts[3] === 'memories') {
    const entry = query.get('panel') === 'history' ? query.get('historyEntryId') : null;
    const file = query.get('file');
    return {redirect: entry ? hashOf(parts[1]!, 'memories/histories', {historyEntryId: entry}) : file ? hashOf(parts[1]!, 'memories/files', {path: file}) : hashOf(parts[1]!, 'memories/files')};
  }
  if (parts[0] === 'u' && parts[2] === 'settings') {
    if (parts.length <= 3) return withQuery(hashOf(parts[1]!, 'general'));
    const page = parts.slice(3).join('/');
    return redirectMoved(parts[1]!, page, query, search) ?? {page, query};
  }
  return withQuery(hashOf(accountId, 'general'));
}

/** The account a hash names (`#/u/<account>/…`), if it names one. */
export const accountNamedBy = (hash: string): string | undefined => /^#\/u\/([^/?#]+)/.exec(hash)?.[1];

/** Whether a hash the page moved to names another account than the one it draws: that is another page, as a first load
 * makes it (the account's own environment, and another profile's account followed there), not a redraw. */
export const movesAccount = (hash: string, accountId: string): boolean => {
  const named = accountNamedBy(hash);
  return named !== undefined && named !== accountId;
};

export const hashOf = (accountId: string, page: string, query?: Record<string, string>): string => `#/u/${accountId}/${page === 'inbox' ? '' : 'settings/'}${page}${query && Object.keys(query).length ? `?${new URLSearchParams(query)}` : ''}`;

export type Gate = 'eligible' | 'site-engine' | 'mini-popup' | 'experiments' | 'live-folders';
export type MenuItem = {
  id: string;
  label: string;
  /** Under `settings/`; an item without one opens `href` outside Settings. */
  page?: string;
  href?: string;
  terms?: readonly string[];
  /** Other pages this item is current for, as prefixes. */
  alsoCurrentFor?: readonly string[];
  isFuzzy?: boolean;
  gate?: Gate;
  children?: readonly MenuItem[];
};
export type MenuSection = {heading?: string; items: readonly MenuItem[]};

// Group by the job to be done. Internal route names stay stable so saved
// links, native shortcuts and the agent reach the same destination.
export const MENU: readonly MenuSection[] = [
  {
    items: [
      {id: 'general', label: t('General'), page: 'general'},
      {id: 'account', label: t('Account'), page: 'account'},
    ],
  },
  {
    heading: t('Browser'),
    items: [
      {id: 'privacy', label: t('Privacy & Security'), page: 'privacy'},
      {id: 'notifications', label: t('Notifications'), page: 'notifications', alsoCurrentFor: ['inbox']},
      {id: 'webkit', label: t('Browser engine'), page: 'experiments/webkit', gate: 'site-engine'},
      {id: 'extensions', label: t('Extensions'), href: 'chrome://extensions',
        terms: ['import extension', 'install', 'Chrome web store', 'Firefox', 'Safari', 'WebExtension', 'XPI', 'CRX', 'appex', 'add-ons', 'addons']},
    ],
  },
  {
    heading: t('Customize'),
    items: [
      {id: 'appearance', label: t('Appearance'), page: 'appearance'},
      {id: 'widgets', label: t('Widgets'), page: 'experiments/widgets'},
      {id: 'shortcuts', label: t('Shortcuts'), page: 'shortcuts'},
      {id: 'mini-popup', label: t('Mini popup'), page: 'mini-popup', gate: 'mini-popup'},
      {id: 'lasso', label: t('Lasso'), page: 'lasso'},
    ],
  },
  {
    heading: t('Workspace'),
    items: [
      {id: 'spaces', label: t('Spaces'), page: 'spaces'},
      {id: 'shared', label: t('Shared'), page: 'shared'},
      {id: 'live-folders', label: t('Live folders'), page: 'live-folders', gate: 'live-folders'},
      {id: 'projects', label: t('Projects'), page: 'projects'},
    ],
  },
  {
    heading: t('Agent'),
    items: [
      {id: 'agents', label: t('Your agent'), page: 'agents'},
      {id: 'model', label: t('Models'), page: 'model'},
      {id: 'voice', label: t('Voice'), page: 'voice'},
      {
        id: 'memories',
        label: t('Memory'),
        page: 'memories/files',
        children: [
          {id: 'memories/files', label: t('Saved memories'), page: 'memories/files', isFuzzy: true},
          {id: 'memories/histories', label: t('History'), page: 'memories/histories', isFuzzy: true},
          {id: 'memories/settings', label: t('Memory settings'), page: 'memories/settings', isFuzzy: true},
        ],
      },
      {id: 'plugins', label: t('Skills & MCPs'), page: 'plugins/skills', alsoCurrentFor: ['plugins/agents', 'plugins/mcps'], isFuzzy: true},
      {id: 'permissions', label: t('Permissions'), page: 'permissions'},
      {id: 'computer-use', label: t('Computer Use'), page: 'computer-use'},
      {id: 'context-awareness', label: t('Context Awareness'), page: 'experiments/context-awareness'},
    ],
  },
  {
    heading: t('Automations'),
    items: [
      {id: 'routines', label: t('Routines'), page: 'routines', isFuzzy: true},
      {id: 'playbooks', label: t('Playbooks'), page: 'experiments/playbooks'},
      {id: 'channels', label: t('Channels'), page: 'channels'},
    ],
  },
  {
    heading: t('Activity'),
    items: [
      {id: 'recordings', label: t('Recordings'), page: 'recordings'},
      {id: 'archived-chats', label: t('Archived chats'), page: 'archived-chats'},
      {id: 'statistics', label: t('Statistics'), page: 'statistics'},
    ],
  },
  {
    heading: t('Advanced'),
    items: [
      {id: 'developers', label: t('Developers'), page: 'developers', isFuzzy: true},
      {id: 'experiments', label: t('Experiments'), page: 'experiments', alsoCurrentFor: ['communication', 'experiments/detect-tools', 'experiments/live-tab']},
    ],
  },
  {
    heading: t('Help'),
    items: [
      {id: 'docs', label: t('Docs'), href: 'https://withaux.com/docs'},
      {id: 'community', label: t('Community'), href: 'https://discord.gg/dhyGyFT5S2'},
    ],
  },
];

/** `isKnown`: false until the daemon has said whether the account is eligible; a gated page waits for it. `experiments`: the
 * browser's Experiments switches, absent where it has none (an older browser), where every feature stays as it was. */
export type Capabilities = {isEligible: boolean; hasMiniPopup: boolean; hasSiteEngine?: boolean; isKnown?: boolean; experiments?: Experiments};

const GATES: Readonly<Record<Gate, (capabilities: Capabilities) => boolean>> = {
  eligible: capabilities => capabilities.isEligible,
  'site-engine': capabilities => capabilities.hasSiteEngine !== false,
  'mini-popup': capabilities => capabilities.hasMiniPopup,
  experiments: capabilities => capabilities.experiments !== undefined,
  'live-folders': capabilities => capabilities.experiments?.liveFolders !== false,
};

/** Page-level gates (decoupled from MENU so pages opened from Experiments stay gated in routing and search). */
export const PAGE_GATES: Readonly<Record<string, Gate>> = {
  'experiments/webkit': 'site-engine',
  'mini-popup': 'mini-popup',
  'live-folders': 'live-folders',
  communication: 'eligible',
  'experiments/detect-tools': 'eligible',
  'experiments/live-tab': 'eligible',
};

/** Section-level gates so search omits gated sections of always-shown pages (such as Experiments › Internal). */
export const SECTION_GATES: readonly {page: string; section: string; gate: Gate}[] = [
  {page: 'experiments', section: 'Slipstream by Aux', gate: 'mini-popup'},
  {page: 'experiments', section: t('Browser'), gate: 'experiments'},
  {page: 'experiments', section: t('Internal'), gate: 'eligible'},
];

const isShown = (item: MenuItem, capabilities: Capabilities) => item.gate === undefined || GATES[item.gate](capabilities);

/** The menu for this account and browser: gated items left out, and sections left empty dropped. */
export const menuFor = (capabilities: Capabilities): MenuSection[] => MENU.map(section => ({...section, items: section.items.filter(item => isShown(item, capabilities))})).filter(section => section.items.length > 0);

/** The pages this account or browser does not offer, which routing and search leave out with everything under them. */
export const hiddenPages = (capabilities: Capabilities): string[] =>
  Object.entries(PAGE_GATES)
    .filter(([, gate]) => !GATES[gate](capabilities))
    .map(([page]) => page);

/** Gated sections omitted from search on pages that remain shown. */
export function hiddenSections(capabilities: Capabilities): ReadonlyMap<string, readonly string[]> {
  const hidden = new Map<string, string[]>();
  for (const {page, section, gate} of SECTION_GATES) {
    if (GATES[gate](capabilities)) continue;
    const list = hidden.get(page);
    if (list) list.push(section);
    else hidden.set(page, [section]);
  }
  return hidden;
}

const isUnder = (page: string, prefix: string) => page === prefix || page.startsWith(`${prefix}/`);

export const isMemoryOpen = (page: string): boolean => isUnder(page, 'memories');

const matches = (item: MenuItem, page: string) => [item.page!, ...(item.alsoCurrentFor ?? [])].some(prefix => (item.isFuzzy ? isUnder(page, prefix) : page === prefix));

/** The id of the item marked current. Under Memory it is the child, never the parent. */
export function currentItem(page: string): string | undefined {
  for (const item of MENU.flatMap(section => section.items)) {
    const child = item.children?.find(child => matches(child, page));
    if (child) return child.id;
    if (item.children) continue;
    if (item.page && matches(item, page)) return item.id;
  }
  return undefined;
}

/** Search breadcrumbs and aliases follow the menu, including tabs and Memory children. */
const categories = new Map(MENU.flatMap(section => section.items.flatMap(item =>
  [item, ...(item.children ?? [])].map(each => [each.id, section.heading] as const))));
export const categoryFor = (page: string) => categories.get(currentItem(page) ?? page);

/** Pages that fill the panel themselves, without the page column's padding (section 2). */
export const fillsPanel = (page: string): boolean => ['recordings', 'experiments/live-tab', 'experiments/detect-tools', 'memories/files', 'memories/histories', 'memories/import'].some(prefix => isUnder(page, prefix)) || /^(routines|plugins\/skills)\/[^/]+/.test(page);
