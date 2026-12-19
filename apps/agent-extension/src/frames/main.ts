import '../tokens/tokens.css';
import './frames.css';
import {addressOf, applyFrameScheme, createLink, hostLink, type Link} from './frame.ts';
import {HOST_KEY} from '../content/frame-host.ts';
import {applyDocumentDirection} from '../strings/dir.ts';
import {useCatalog} from './strings.ts';

type FrameChrome = {
  extension?: {inIncognitoContext?: boolean};
  i18n: {getMessage(name: string): string; getUILanguage(): string};
  runtime: {connect(info: {name: string}): never; lastError?: {message?: string}; sendMessage(message: object): Promise<unknown>; getURL(path: string): string};
  storage: {local: {get(key: string): Promise<Record<string, unknown>>}};
  tabs: {getCurrent(): Promise<{id?: number} | undefined>; sendMessage(tabId: number, message: object, options: {frameId: number}): Promise<unknown>};
};
declare const chrome: FrameChrome;

applyDocumentDirection(document.documentElement, {i18n: typeof chrome !== 'undefined' ? chrome.i18n : undefined});

const address = addressOf(location.hash);
const root = document.getElementById('root')!;
// The frame follows Aux's scheme (Incognito dark, else the Space's native tint, else the system's), not the site's.
applyFrameScheme(document.documentElement, {
  isIncognito: typeof chrome !== 'undefined' && chrome.extension?.inIncognitoContext === true,
});

if (address) {
  const {route, parameters} = address;
  const frameId = parameters.frameId as string;
  /** The host's key, asked of the content script in this tab's top document: a question only the extension can put. */
  const hostKey = async () => {
    const tab = await chrome.tabs.getCurrent();
    return tab?.id === undefined ? undefined : ((await chrome.tabs.sendMessage(tab.id, {type: HOST_KEY, frameId}, {frameId: 0})) as {key?: string} | undefined)?.key;
  };
  // Each larger frame's code is fetched while the host is being made sure of; nothing is drawn, and nothing of the
  // browser's is asked, until it is.
  const starts: Record<string, () => Promise<(link: Link) => void>> = {
    'selection-handle': () => import('./simple.ts').then(frames => link => frames.selectionHandle(root, link, parameters)),
    'translate-status': () => import('./translate-status.ts').then(frame => link => frame.translateStatus(root, link, chrome.i18n.getUILanguage())),
    lasso: () =>
      import('./lasso.ts').then(frame => link =>
        frame.lassoPopup(root, link, parameters, {
          connect: () => chrome.runtime.connect({name: 'lasso:transform'}),
          lastError: () => chrome.runtime.lastError?.message,
          cachedSettings: async accountId => (accountId === undefined ? undefined : ((await chrome.storage.local.get(`aux.lasso.v2:${String(accountId)}`))[`aux.lasso.v2:${String(accountId)}`] as never)),
          loadSettings: async () => ((await chrome.runtime.sendMessage({type: 'lasso:get-settings'})) as {ok?: boolean; settings?: never}).settings,
          copy: value => navigator.clipboard.writeText(value),
          openTop: href => void window.open(href, '_top'),
          // The answer is Markdown, drawn by the chat's renderer, which arrives with the first answer.
          renderAnswer: (element, markdown, isStreaming) => import('./answer.tsx').then(({renderAnswer}) => renderAnswer(element, markdown, isStreaming)),
          unmountAnswer: element => void import('./answer.tsx').then(({unmountAnswer}) => unmountAnswer(element)),
        }),
      ),
  };
  const start = starts[route]?.();
  if (start) {
    useCatalog(chrome.i18n);
    void Promise.all([hostLink(window, frameId, location.hash, hostKey, port => createLink(window, frameId, port)), start]).then(([link, draw]) => draw(link));
  }
}
