// aux-settings.html: Settings, by its address. `#/u/<account>/settings/<page>` names the page; the short
// forms redirect under the page's own account. An address that names no page opens General.
import '../tokens/tokens.css';
import '../kit/kit.css';
import './settings.css';
import {createRoot} from 'react-dom/client';
import {pageStorage} from '../chat/composer/access.ts';
import {failureText, whenReachable} from '../chat/session/reach.ts';
import {loadRichEditor, RichEditorContext} from '../chat/composer/rich/context.ts';
import {pageBrowserBinding, type BindingBrowser} from '../platform/binding.ts';
import type {AuxChrome} from '../platform/chrome.ts';
import {createBridge} from '../platform/bridge.ts';
import {createDaemon} from '../platform/daemon.ts';
import {DAEMON_ORIGIN} from '../platform/daemon-address.ts';
import {markWindowPage} from '../platform/window-page.ts';
import {eventBus} from '../platform/event-bus.ts';
import {lassoSettingsKey} from '../platform/lasso-cache.ts';
import {EXPERIMENTS_CHANGED, hasExperiments, readExperiments} from '../platform/experiments.ts';
import {createDaemonSettings} from './daemon-settings.ts';
import {ErrorBoundary} from './kit/Kit.tsx';
import {browserSettingsChanged, type Api, type BrowserData, type Env} from './env.ts';
import type {Health} from './pages/general.ts';
import {accountNamedBy, addressOf, hashOf, movesAccount, type Capabilities} from './routes.ts';
import {followAccount, type AccountChrome} from '../platform/follow-account.ts';
import {isBuilt, SettingsApp} from './SettingsApp.tsx';
import {createToaster} from './toasts.ts';
import {t} from '../strings/t.ts';
import {applyDocumentDirection} from '../strings/dir.ts';
import channelsPicture from '../../../../assets/extension-art/channels.svg?url';
import developersPicture from '../../../../assets/extension-art/developers.svg?url';
import lassoPicture from '../../../../assets/extension-art/lasso.svg?url';
import miniPopupPicture from '../../../../assets/extension-art/mini-popup.svg?url';

type Setting = {get(details: object): Promise<{value: boolean; levelOfControl?: string}>; set(details: {value: boolean}): Promise<void>};
declare const chrome: AuxChrome & {
  history: {search(query: object): Promise<{url?: string}[]>};
  windows: AuxChrome['windows'] & {create(options: object): Promise<{id?: number}>; onRemoved: {addListener(listener: (windowId: number) => void): void; removeListener(listener: (windowId: number) => void): void}};
  auxMiniPopup?: Api;
  auxBrowserImport?: Api;
  auxAdblock?: Api;
  browsingData?: {remove(options: object, kinds: object): Promise<void>};
  cookies?: {getAll(filter: object): Promise<{domain: string}[]>};
  downloads?: {search(query: object): Promise<unknown[]>};
  privacy?: {websites?: {thirdPartyCookiesAllowed?: Setting}}; runtime: {getManifest(): {version: string; version_name?: string}; sendMessage(message: unknown): Promise<unknown>; onMessage: {addListener(listener: (message: unknown) => void): void}}; storage: {local: {get(key: string | string[] | null): Promise<Record<string, unknown>>; set(items: Record<string, unknown>): Promise<void>; remove(key: string | string[]): Promise<void>}}};

/** The browser's own data behind Security & Privacy; a part is absent where its API is. */
function browserData(): BrowserData {
  const cookieSetting = chrome.privacy?.websites?.thirdPartyCookiesAllowed;
  return {
    ...(chrome.browsingData ? {removeData: (options, kinds) => chrome.browsingData!.remove(options, kinds)} : {}),
    ...(chrome.history ? {historyUrls: async (since, limit) => (await chrome.history.search({text: '', maxResults: limit, startTime: since ?? 0})).map(visit => visit.url ?? '')} : {}),
    ...(chrome.cookies ? {cookieDomains: async () => (await chrome.cookies!.getAll({})).map(cookie => cookie.domain)} : {}),
    ...(chrome.downloads ? {downloadsSince: async since => (await chrome.downloads!.search(since === undefined ? {} : {startedAfter: new Date(since).toISOString()})).length} : {}),
    ...(cookieSetting ? {thirdPartyCookies: {get: () => cookieSetting.get({}), set: value => cookieSetting.set({value})}} : {}),
    ...(chrome.tabs.getCurrent && chrome.tabs.onUpdated ? {tabs: browserTabs(chrome.tabs.getCurrent)} : {}),
    ...(typeof (document.createElement('webview') as {attachTab?: unknown}).attachTab === 'function' ? {webview: () => document.createElement('webview') as HTMLElement & {attachTab(tabId: number): Promise<void>}} : {}),
  };
}

function browserTabs(getCurrent: () => Promise<{id?: number} | undefined>): NonNullable<BrowserData['tabs']> {
  const {onCreated, onRemoved, onUpdated, onActivated, onReplaced} = chrome.tabs;
  const events = [onCreated, onRemoved, onActivated, onReplaced].filter(event => event !== undefined);
  return {
    list: () => chrome.tabs.query({}),
    current: async () => (await getCurrent())?.id,
    onChange(listener) {
      // A tab's loading, favicon and sound don't change the list: only its address, title and discarding do.
      const onTabUpdated = (_id: number, change: {url?: string; title?: string; discarded?: boolean}) => (change.url !== undefined || change.title !== undefined || change.discarded !== undefined ? listener() : undefined);
      events.forEach(event => event.addListener(listener));
      onUpdated?.addListener(onTabUpdated);
      return () => (events.forEach(event => event.removeListener(listener)), onUpdated?.removeListener(onTabUpdated));
    },
  };
}

const HEALTH = `${DAEMON_ORIGIN}/health`;
const APP_ICONS = import.meta.glob<string>('../assets/app-icons/{aurora,lagoon,violet,ember,chrome}-{light,dark}.png', {eager: true, query: '?url', import: 'default'});
const ICON_ORDER = ['aurora', 'lagoon', 'violet', 'ember', 'chrome'].flatMap(light => [`${light}-dark`, `${light}-light`]);

const daemon = createDaemon(chrome);
const subscribe = eventBus(daemon);
// A browser setting the agent changed from a chat shows at once on an open page (agent/settings-control.ts).
subscribe(['browser-settings:changed'], browserSettingsChanged);
// Let the worker refresh its cached Context Awareness toggle immediately on toggle, pause, or resume.
subscribe(['settings:changed'], ({data}) => {
  if (data.key === 'contextAwareness') void chrome.runtime.sendMessage({type: 'context-awareness:refresh'}).catch(() => {});
});
const toaster = createToaster();
const settings = createDaemonSettings(daemon, toaster, (accountId, value) => chrome.storage.local.set({[lassoSettingsKey(accountId)]: value}), subscribe);
applyDocumentDirection();
markWindowPage();
const root = createRoot(document.getElementById('root')!);
const manifest = chrome.runtime.getManifest();
const prefs = chrome.auxBrowserPreferences as unknown as Api | undefined;

async function health(): Promise<Health | null> {
  try {
    const reply = await fetch(HEALTH, {signal: AbortSignal.timeout(2_000)});
    return reply.ok ? ((await reply.json()) as Health) : null;
  } catch {
    return null;
  }
}

let cachedEnvironment: {key: string; env: Env} | undefined;

function draw(accountId: string, capabilities: Capabilities, canonicalize = true) {
  let address = addressOf(location.hash, accountId);
  if ('redirect' in address) {
    if (canonicalize) return location.replace(address.redirect);
    // Before the daemon binding resolves on a bare `#/settings/...` URL, draw the page immediately so
    // browser-owned settings stay usable even when the daemon is down, without rewriting the hash to `#/u/0/...`.
    const resolved = addressOf(address.redirect, accountId);
    if ('redirect' in resolved) return;
    address = resolved;
  }
  // No page by that name: General, here. `main.html` sends every Settings address back to this page, so handing it one
  // this page does not serve went round without end.
  if (!isBuilt(address.page)) {
    if (canonicalize) return location.replace(hashOf(accountId, 'general'));
    address = {page: 'general', query: address.query};
  }
  const environmentKey = `${accountId}\n${address.query.toString()}`;
  const env: Env = cachedEnvironment?.key === environmentKey ? cachedEnvironment.env : {
    accountId,
    daemon,
    browserBinding: binding => pageBrowserBinding(chrome as unknown as BindingBrowser, binding, 'own-tab'),
    subscribe,
    settings,
    toaster,
    prefs,
    popup: chrome.auxMiniPopup,
    importer: chrome.auxBrowserImport,
    profile: chrome.storage?.local && {get: async key => (await chrome.storage.local.get(key))[key], set: (key, value) => chrome.storage.local.set({[key]: value}), resetRanking: () => import('../search/ledger.ts').then(module => module.clearAllRankingLedgers(chrome.storage.local))},
    // The default for actions it keeps is the extension's, which the worker reads too.
    localStorage: pageStorage() ?? localStorage,
    manifestVersion: manifest.version_name ?? manifest.version,
    isMac: navigator.platform.startsWith('Mac'),
    health,
    query: address.query,
    navigate(page, query, how) {
      const next = hashOf(accountId, page, query);
      if (how === 'replace') location.replace(next);
      else location.assign(next);
    },
    open: to => void chrome.tabs.create({url: to}),
    replaceWith: to => location.replace(to),
    openPopup: address =>
      new Promise((resolve, reject) => {
        // chrome.windows where the browser has it; a plain window.open, which cannot say when it closed, where not.
        if (!chrome.windows?.create) return void (window.open(address, '_blank', 'popup,width=520,height=720'), resolve());
        // A window the browser will not make (an address it refuses) is the caller's failure to say.
        chrome.windows.create({url: address, type: 'popup', width: 520, height: 720}).then(popup => {
          const closed = (windowId: number) => (windowId === popup.id ? (chrome.windows.onRemoved.removeListener(closed), resolve()) : undefined);
          chrome.windows.onRemoved.addListener(closed);
        }, reject);
      }),
    fetchHelp: async name => {
      const response = await fetch(`${DAEMON_ORIGIN}/help/${name}.md`);
      if (!response.ok) throw new Error(t('The daemon answered {1}.', response.status));
      return response.text();
    },
    copy: text => navigator.clipboard.writeText(text),
    saveFile(filename, content) {
      const link = Object.assign(document.createElement('a'), {href: URL.createObjectURL(new Blob([content])), download: filename});
      link.click();
      URL.revokeObjectURL(link.href);
    },
    adblock: chrome.auxAdblock,
    browser: browserData(),
    extensionId: chrome.runtime.id,
    favicon: (pageUrl, size) => `chrome-extension://${chrome.runtime.id}/_favicon/?pageUrl=${encodeURIComponent(pageUrl)}&size=${size}`,
    bridge: createBridge(daemon, chrome.extension.inIncognitoContext ? 'incognito' : 'default'),
    host: {
      isIncognito: chrome.extension.inIncognitoContext,
      channelsPictureUrl: channelsPicture,
      cliPictureUrl: developersPicture,
      lassoPictureUrl: lassoPicture,
      miniPopupPictureUrl: miniPopupPicture,
      appIconUrl: index => Object.entries(APP_ICONS).find(([path]) => path.includes(`/${ICON_ORDER[index]}.png`))?.[1] ?? '',
    },
    experimentChanged() {
      void readSwitches();
      // The worker and Aux's other pages (⌘T, other Settings windows) hear it; this page does not hear its own message.
      void chrome.runtime.sendMessage({type: EXPERIMENTS_CHANGED}).catch(() => {});
    },
  };
  cachedEnvironment = {key: environmentKey, env};
  root.render(
    <ErrorBoundary>
      <RichEditorContext value={loadRichEditor}>
        <SettingsApp env={env} page={address.page} capabilities={capabilities} isEmbedded={location.pathname.endsWith('/sidepanel.html')} />
      </RichEditorContext>
    </ErrorBoundary>,
  );
}

// Draw immediately so browser-owned pages work even if the daemon is down, but wait until the daemon
// binding resolves before canonicalizing a bare `#/settings/...` hash to a specific account.
const namedAccount = accountNamedBy(location.hash);
let accountId = namedAccount ?? '0';
let bindingKnown = Boolean(namedAccount);
let capabilities: Capabilities = {isEligible: false, hasSiteEngine: typeof prefs?.commitCommand === 'function', hasMiniPopup: chrome.auxMiniPopup !== undefined, isKnown: false};
const redraw = () => draw(accountId, capabilities, bindingKnown);
/** Settings › Experiments' switches, which offer or take away its own page and Live folders (routes.ts gates). */
async function readSwitches() {
  capabilities = {...capabilities, experiments: hasExperiments(prefs) ? await readExperiments(prefs) : undefined};
  redraw();
}
const switchesRead = readSwitches();
// Changed from another Settings window or by the agent (`browser-settings:changed`): the menu follows at once.
chrome.runtime.onMessage.addListener(message => void ((message as {type?: unknown} | null)?.type === EXPERIMENTS_CHANGED ? readSwitches() : undefined));
subscribe(['browser-settings:changed'], () => void readSwitches());
// A move to another account's address (Account's "Delete account" lands on the next one) loads afresh, as main.html did.
window.addEventListener('hashchange', () => (bindingKnown && movesAccount(location.hash, accountId) ? location.reload() : redraw()));
redraw();
void whenReachable(() => daemon.binding(), setTimeout).then(async binding => {
  accountId = String(binding.accountId);
  bindingKnown = true;
  await followAccount(chrome as unknown as AccountChrome, accountId, daemon, message => toaster.show({kind: 'error', title: message}));
  redraw();
  const isEligible = await daemon.query('analytics.isExperimentalEligible', {accountId: binding.accountId}).then(answer => answer === true, () => false);
  // A gated page is known once the switches are read too, so Experiments or Live folders opened by address stays open.
  await switchesRead;
  capabilities = {...capabilities, isEligible, isKnown: true};
  redraw();
}).catch(failure => toaster.show({kind: 'error', title: failureText(failure)}));
