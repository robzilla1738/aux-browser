import {savedAccessFields} from '../chat/composer/access.ts';
import type {RegisteredScript, Sender} from './chrome.ts';
import type {Route} from './bridge.ts';
import type {Lease} from './lease.ts';

export const NOT_TOP_PAGE = 'Remix must start from the current top-level page.';
export const TABS_STALE = 'Select attached tabs again before using Remix.';
export const CHANGED = 'The page or profile changed while Remix was starting.';
export const REMIX_SCRIPT = 'aux-content/remix.js';
const site = (id: string, match: string, allFrames: boolean): Required<RegisteredScript> => ({id, matches: [match], js: [REMIX_SCRIPT], runAt: 'document_idle', allFrames, world: 'ISOLATED', persistAcrossSessions: true});
// Gmail may draw a thread inside a frame; Slack's script runs in the top frame only (conformance, worker 2).
export const SITE_SCRIPTS = [site('aux-remix-gmail-v2', 'https://mail.google.com/*', true), site('aux-remix-slack-v2', 'https://app.slack.com/*', false)];

/** Whether a registration differs from Aux's in any field 8a names; a field Chromium leaves out is its default. */
const differs = (given: RegisteredScript, wanted: Required<RegisteredScript>) =>
  JSON.stringify([given.matches, given.js, given.runAt ?? 'document_idle', given.allFrames ?? false, given.world ?? 'ISOLATED', given.persistAcrossSessions ?? true]) !==
  JSON.stringify([wanted.matches, wanted.js, wanted.runAt, wanted.allFrames, wanted.world, wanted.persistAcrossSessions]);
export const enabledKey = (accountId: number) => `aux.remix.v2:${accountId}`;

/** The account's `remix` setting (12c point 32): `{enabled (default true), scripts (default [], at most 20)}`. */
export type RemixSetting = {enabled: boolean; scripts: UserSite[]};
type UserSite = {host: string; source: string; allFrames: boolean};
export const USER_PREFIX = 'aux-remix-user-v2-';
const HOST = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/i;

/** The setting as stored, with its defaults; a person's site that is not a plain `https` host is dropped. */
export function remixSetting(value: unknown): RemixSetting {
  const given = (typeof value === 'object' && value !== null ? value : {}) as {enabled?: unknown; scripts?: unknown};
  const scripts = (Array.isArray(given.scripts) ? given.scripts : [])
    .slice(0, 20)
    .filter((site): site is {host: string; source: string; allFrames?: unknown} => typeof site?.host === 'string' && HOST.test(site.host) && typeof site.source === 'string' && site.source.length <= 50_000)
    .map(site => ({host: site.host.toLowerCase(), source: site.source, allFrames: site.allFrames === true}));
  return {enabled: given.enabled !== false, scripts};
}

/** A person's own Remix site as a user script: their source, after a small `aux` helper whose `prompt` asks the worker. */
export const userScript = (site: UserSite) => ({
  id: `${USER_PREFIX}${site.host}`,
  matches: [`https://${site.host}/*`],
  js: [{code: `const aux = Object.freeze({prompt: args => chrome.runtime.sendMessage({type: 'remix:prompt', args})});\n${site.source}`}],
  world: 'USER_SCRIPT' as const,
  allFrames: site.allFrames,
  runAt: 'document_idle' as const,
});
export type UserScript = ReturnType<typeof userScript>;
export const pendingKey = (accountId: number, targetId: string) => `aux.remix.pending.v2:${accountId}:${targetId}`;

type Origin = {tabId: number; windowId: number; documentId: string};
type Reference = {targetId: string; url: string; documentCapability: string};

export type RemixArgs = {prompt?: unknown; title?: unknown; attachments?: unknown; trigger?: unknown; openSidepanel?: unknown};

export type RemixDeps = {
  forTab?(tabId: number): Promise<Pick<import('../platform/daemon.ts').Daemon, 'binding' | 'mutate'>>;
  route(): Promise<Route>;
  /** The address the tab shows now. */
  tabUrl(tabId: number): Promise<string | undefined>;
  targetOf(tabId: number): Promise<string | undefined>;
  mutate(path: string, input: object): Promise<unknown>;
  query(path: string, input: object): Promise<unknown>;
  local: {get(key: string): Promise<Record<string, unknown>>; set(items: Record<string, unknown>): Promise<void>};
  openPanel(tabId: number): Promise<void>;
  setPanelPath(tabId: number, path: string): Promise<void>;
  scripts: {registered(ids: string[]): Promise<RegisteredScript[]>; register(scripts: RegisteredScript[]): Promise<void>; update(scripts: RegisteredScript[]): Promise<void>; unregister(ids: string[]): Promise<void>};
  /** Injects the Remix script into the open tabs matching `match`, in all frames or the top one; failures are ignored. */
  injectOpen(match: string, file: string, allFrames: boolean): Promise<void>;
  /** chrome.userScripts, absent when the person has not allowed user scripts. */
  userScripts?: {registered(): Promise<string[]>; register(scripts: UserScript[]): Promise<void>; unregister(ids: string[]): Promise<void>; allowMessaging(): Promise<void>};
  /** captureTabReferences for the page the click came from: its reference, or the error. Absent: the browser cannot, and attached tabs are refused. */
  captureReference?(origin: Origin): Promise<{references: Reference[]; ownerGeneration: string} | {error: string}>;
  /** validateTabReferences in its page form: undefined when the references still hold. */
  validateReferences?(origin: Origin, references: Reference[], ownerGeneration: string): Promise<string | undefined>;
  lease: Lease;
  now(): number;
};

export function createRemix(deps: RemixDeps) {
  async function prompt(args: RemixArgs, sender: Sender): Promise<{ok: true; sessionId: string}> {
    const tab = sender.tab;
    if (tab?.id === undefined || sender.frameId !== 0 || !sender.url || sender.url !== tab.url) throw new Error(NOT_TOP_PAGE);
    if (typeof args.prompt !== 'string' || !args.prompt.trim()) throw new Error('Remix needs a prompt.');
    let attachments = Array.isArray(args.attachments) ? args.attachments : [];
    const tabId = tab.id;
    // An attached tab is the page itself, made into a reference by the browser under the click (12c point 23),
    // and checked again before the chat is made.
    const origin: Origin = {tabId, windowId: tab.windowId, documentId: sender.documentId ?? ''};
    let held: {references: Reference[]; ownerGeneration: string} | undefined;
    if (attachments.some(attachment => (attachment as {type?: unknown} | null)?.type === 'tab')) {
      const captured = deps.captureReference && sender.documentId ? await deps.captureReference(origin) : {error: TABS_STALE};
      if ('error' in captured) throw new Error(captured.error || TABS_STALE);
      const [reference] = captured.references;
      if (!reference) throw new Error(TABS_STALE);
      held = captured;
      attachments = attachments.map(attachment => ((attachment as {type?: unknown}).type === 'tab' ? {...(attachment as object), ...reference} : attachment));
    }
    const client = await deps.forTab?.(tabId);
    const spaceId = (await client?.binding())?.chatSpace?.spaceId;
    const route = await deps.route();
    const page = sender.url;
    /** The page, profile and account are checked again around every step; a change fails the request. */
    const check = async () => {
      if (held) {
        const error = await deps.validateReferences?.(origin, held.references, held.ownerGeneration);
        if (error !== undefined || !deps.validateReferences) throw new Error(error || TABS_STALE);
      }
      const now = await deps.route();
      if ((await deps.tabUrl(tabId)) !== page || now.accountId !== route.accountId || now.profileId !== route.profileId) throw new Error(CHANGED);
    };
    const step = async <Result>(work: () => Promise<Result>) => {
      await check();
      const result = await work();
      await check();
      return result;
    };
    const wantsPanel = args.openSidepanel !== false;
    // Asked for at once, while the person's click still counts as a gesture.
    const opened = wantsPanel ? deps.lease.physical('chrome-side-panel-open', () => deps.openPanel(tabId)) : undefined;
    opened?.catch(() => {});
    const targetId = await step(() => deps.targetOf(tabId));
    if (!targetId) throw new Error(NOT_TOP_PAGE);
    const timestamp = deps.now();
    const user = {role: 'user', content: args.prompt, timestamp};
    const access = await savedAccessFields(deps.local);
    const created = (await step(() =>
      (client ?? deps).mutate('sessions.createAndPrompt', {
        accountId: route.accountId,
        ...access,
        ...(typeof args.title === 'string' ? {title: args.title} : {}),
        trigger: args.trigger ?? {type: 'user', source: 'remix'},
        activeTabTargetId: targetId,
        browserBinding: {profileId: route.profileId, ...(spaceId && {spaceId}), browserMode: route.browserMode, windowId: tab.windowId, anchorTargetId: targetId},
        message: attachments.length ? [{role: 'user-message-metadata', attachments, timestamp: timestamp - 1}, user] : user,
      }),
    )) as {id?: string; sessionId?: string};
    const sessionId = created.sessionId ?? created.id;
    if (!sessionId) throw new Error('The chat was not created.');
    if (wantsPanel) {
      await opened;
      await step(() => deps.lease.physical('chrome-local-set', () => deps.local.set({[pendingKey(route.accountId, targetId)]: sessionId})));
      await deps.lease.physical('chrome-side-panel-set', () => deps.setPanelPath(tabId, `sidepanel.html#/u/${route.accountId}/sidepanel?sessionId=${sessionId}`));
    }
    return {ok: true, sessionId};
  }

  async function refresh() {
    const {accountId} = await deps.route();
    const setting = remixSetting(await deps.query('settings.get', {accountId, key: 'remix'}));
    const {enabled} = setting;
    const key = enabledKey(accountId);
    const stored = (await deps.local.get(key))[key] as {enabled?: unknown} | undefined;
    if (stored?.enabled !== enabled) await deps.lease.physical('chrome-local-set', () => deps.local.set({[key]: {enabled}}));
    return {enabled, accountId, setting};
  }

  /** The built-in site scripts while Remix is on (a differing one updated, so an older registration takes Aux's
   * file); the person's own sites as user scripts, old ones removed first. */
  async function register(enabled: boolean, sites: UserSite[]) {
    const registered = await deps.scripts.registered(SITE_SCRIPTS.map(script => script.id));
    const byId = new Map(registered.map(script => [script.id, script]));
    const missing = SITE_SCRIPTS.filter(script => !byId.has(script.id));
    const changed = SITE_SCRIPTS.filter(script => byId.has(script.id) && differs(byId.get(script.id)!, script));
    if (enabled && missing.length) await deps.lease.physical('chrome-scripting-register', () => deps.scripts.register(missing));
    if (enabled && changed.length) await deps.lease.physical('chrome-scripting-register', () => deps.scripts.update(changed));
    if (!enabled && registered.length) await deps.lease.physical('chrome-scripting-register', () => deps.scripts.unregister(registered.map(script => script.id)));
    const user = deps.userScripts;
    if (!user) return;
    const old = (await user.registered()).filter(id => id.startsWith(USER_PREFIX));
    if (old.length) await deps.lease.physical('chrome-user-scripts', () => user.unregister(old));
    if (!enabled || !sites.length) return;
    await deps.lease.physical('chrome-user-scripts', () => user.allowMessaging());
    await deps.lease.physical('chrome-user-scripts', () => user.register(sites.map(userScript)));
  }

  return {
    prompt: (args: RemixArgs, sender: Sender) => deps.lease.producer('remix-prompt', {args, sender}, work => prompt(work.args, work.sender)),
    /** `remix:get-enabled`: the account's setting, from the daemon, written where the Remix script reads it. */
    isEnabled: async (): Promise<{ok: true; enabled: boolean; accountId: number}> => {
      const {enabled, accountId} = await refresh();
      return {ok: true, enabled, accountId};
    },
    /** At start-up: the setting written, and the scripts registered to match it. */
    async start() {
      const {setting} = await refresh();
      await register(setting.enabled, setting.scripts);
    },
    /** `remix:sync`: the setting written again, the built-in site scripts registered while it is on, only once, and put into open tabs. */
    async sync(asked: boolean): Promise<{ok: true}> {
      // The given `enabled` is the one just set; the scripts are the stored ones.
      const stored = await refresh().catch(() => undefined);
      if (stored) {
        const key = enabledKey(stored.accountId);
        if (stored.enabled !== asked) await deps.lease.physical('chrome-local-set', () => deps.local.set({[key]: {enabled: asked}}));
      }
      await register(asked, stored?.setting.scripts ?? []);
      // Tabs already open get the button without a reload (conformance, worker 3); the script starts once per page.
      if (asked) for (const script of SITE_SCRIPTS) await deps.lease.physical('chrome-scripting-execute', () => deps.injectOpen(script.matches[0]!, REMIX_SCRIPT, script.allFrames));
      return {ok: true};
    },
  };
}
