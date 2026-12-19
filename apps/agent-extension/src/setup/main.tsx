// aux-setup.html: first run's setup, sign-in by code and the recovery key, by its address
// (`#/onboarding/<step>`, `#/auth/<page>`).
import '../tokens/tokens.css';
import '../kit/kit.css';
import './setup.css';
import {createRoot} from 'react-dom/client';
import type {AuxChrome} from '../platform/chrome.ts';
import {createDaemon} from '../platform/daemon.ts';
import type {Api} from '../settings/env.ts';
import {createToaster} from '../settings/toasts.ts';
import type {SetupEnv} from './env.ts';
import type {ProfileContext} from './auth.ts';
import {SetupApp} from './SetupApp.tsx';
import {leaveSetup} from './steps.ts';
import {auxAddress} from '../platform/pages.ts';
import {applyDocumentDirection} from '../strings/dir.ts';

declare const chrome: AuxChrome & {auxBrowserImport?: Api; auxMiniPopup?: Api};

applyDocumentDirection();

const prefs = chrome.auxBrowserPreferences as unknown as Api | undefined;
// The browser opens the setup window at main.html?setup=1, and the host page keeps the query: only there is the page
// see-through (setup.css).
document.documentElement.toggleAttribute('data-setup-window', new URLSearchParams(location.search).has('setup'));
const daemon = createDaemon(chrome);
const toaster = createToaster();
const root = createRoot(document.getElementById('root')!);

function draw() {
  const [path = '', search = ''] = location.hash.replace(/^#/, '').split('?');
  const env: SetupEnv = {
    daemon,
    toaster,
    prefs,
    popup: chrome.auxMiniPopup,
    importer: chrome.auxBrowserImport,
    storage: localStorage,
    extensionStorage: {get: async key => (await chrome.storage.local.get(key))[key], set: (key, value) => chrome.storage.local.set({[key]: value})},
    session: sessionStorage,
    isMac: navigator.platform.startsWith('Mac'),
    isWindows: navigator.platform.startsWith('Win'),
    path,
    query: new URLSearchParams(search),
    go(to, query, how) {
      const next = `#${to}${query && Object.keys(query).length ? `?${new URLSearchParams(query)}` : ''}`;
      if (how === 'replace') location.replace(next);
      else location.assign(next);
    },
    open: address => void window.open(address, '_blank', 'noopener'),
    // The setup window hands off to the browser; in a tab, a new tab opens on the chats page and this one closes.
    leave: () => leaveSetup(prefs?.finishSetupWindow as (() => Promise<unknown>) | undefined, () => void chrome.tabs.create({url: auxAddress('/')}).then(() => window.close())),
    openInPlace: address => location.replace(address),
    profile: {
      context: async () => ((await chrome.auxAccount.getProfileContext()) ?? null) as ProfileContext | null,
      ...(typeof chrome.auxAccount.setProfileAccount === 'function' ? {bind: (accountId: number) => (chrome.auxAccount.setProfileAccount as (id: number) => Promise<unknown>)(accountId)} : {}),
    },
    isPopupWindow: async () => (await chrome.windows.getCurrent?.())?.type === 'popup',
    closeWindow: () => window.close(),
  };
  root.render(<SetupApp env={env} />);
}

window.addEventListener('hashchange', draw);
draw();
