import {translator} from '../worker/strings.ts';
import {uiDirection} from '../strings/dir.ts';
import {createRemixPage} from './remix-page.ts';
import type {ContentChrome} from './registry.ts';

declare const chrome: ContentChrome & {i18n: {getMessage(name: string): string; getUILanguage?(): string}};

const ONCE = Symbol.for('aux.remix');
const scope = globalThis as {[ONCE]?: boolean};

if (!scope[ONCE]) {
  scope[ONCE] = true;
  const page = createRemixPage({
    document,
    href: () => location.href,
    isTopFrame: window.top === window,
    send: message => chrome.runtime.sendMessage(message),
    local: {get: key => chrome.storage.local.get(key), onChanged: listener => chrome.storage.onChanged.addListener(listener)},
    frame(fire) {
      const id = requestAnimationFrame(fire);
      return () => cancelAnimationFrame(id);
    },
    timer(fire, ms) {
      const id = setTimeout(fire, ms);
      return () => clearTimeout(id);
    },
    observe(target, onChange) {
      const observer = new MutationObserver(onChange);
      observer.observe(target, {childList: true, subtree: true, attributes: true, characterData: true});
      return () => observer.disconnect();
    },
    boxOf: element => element.getBoundingClientRect(),
    styleOf: (element, pseudo) => getComputedStyle(element, pseudo),
    label: translator(name => chrome.i18n.getMessage(name))('handleWithAux'),
    direction: uiDirection(chrome.i18n),
  });
  // With no account yet, a later injection may start it again.
  void page.start().then(isStarted => isStarted || delete scope[ONCE]);
}
