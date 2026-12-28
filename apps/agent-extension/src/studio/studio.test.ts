import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Window} from 'happy-dom';
import {settle} from '../worker/testing/fakes.ts';
import {world} from '../worker/testing/world.ts';
import {initial, keyFor, stylesheet} from './model.ts';
import {hideScript, injection} from './registration.ts';
import {hideRules} from './shadow.ts';
import {selectors, stable} from './selectors.ts';

const SITE = 'https://example.com';
const RULE = {selector: 'div.promo', label: 'Block', count: 1, path: '/'};

test('an update of Aux keeps every saved site working', async () => {
  const {browser, boot, warnings} = world();
  browser.addTab({id: 3, url: SITE + '/'});
  browser.local[keyFor(SITE)] = {...initial, size: 120, javascript: 'go()', hidden: [{...RULE, frame: 'https://ads.example'}]};
  browser.local[keyFor('http://localhost:3000')] = {hidden: [RULE]};
  const life = boot();
  await life.worker.started;
  browser.injected.length = 0;
  // Chromium has cleared the scripts the previous version registered.
  life.events.onInstalled.fire({reason: 'update'});
  await settle();
  const scripts = () => browser.registeredScripts.filter(script => script.id.startsWith('aux-studio-'))
    .map(({js, matches, allFrames}) => [js[0], matches.join(), allFrames]).toSorted();
  const expected = [
    [injection, 'https://example.com/*', false],
    [hideScript, 'http://localhost/*', false],
    [hideScript, 'https://ads.example/*,https://example.com/*', true],
  ].toSorted();
  assert.deepEqual(scripts(), expected);
  assert.deepEqual((browser.userScripts as {id: string}[]).map(script => script.id), ['aux-studio-code-' + encodeURIComponent(SITE)]);
  assert.deepEqual(browser.injected.filter(call => call.tabId === 3).map(call => call.files![0]).toSorted(), [injection, hideScript].toSorted());
  // Nothing to repair: nothing is registered or injected twice.
  life.events.onStartup.fire();
  await settle();
  assert.deepEqual([scripts(), browser.userScripts.length, browser.injected.filter(call => call.tabId === 3).length], [expected, 1, 2]);
  assert.deepEqual(warnings.filter(line => line.includes('Studio')), []);
});

test('a zap in a private window is not recorded', async () => {
  const {browser, boot} = world();
  const life = boot();
  await life.worker.started;
  const zap = (incognito: boolean) => new Promise(resolve => void life.events.onMessage.fire(
    {type: 'studio:zap', selector: 'div.promo', label: 'Block', path: '/'},
    {id: life.chrome.runtime.id, tab: {id: 3, windowId: 1, url: SITE + '/', incognito}, frameId: 0, documentId: 'd', url: SITE + '/', origin: SITE},
    resolve,
  ));
  assert.deepEqual(await zap(true), {temporary: true});
  assert.equal(browser.local[keyFor(SITE)], undefined);
  assert.equal((await zap(false) as {ok: boolean}).ok, true);
  assert.equal((browser.local[keyFor(SITE)] as {hidden: object[]}).hidden.length, 1);
});

test('text size scales the size the site chose, and icon fonts keep their font', () => {
  assert.match(stylesheet({...initial, size: 110}, 10), /font-size:11px !important/);
  assert.match(stylesheet({...initial, font: 'serif'}, 16), /not\([^{]*material-symbols[^{]*\.fa,/);
});

test('names a framework makes up are not used to find an element again', () => {
  for (const name of [':r3:', '_r_3_', '«r1»', 'radix-:r3:', 'ember123', 'headlessui-menu-button-1', 'css-1abc', 'Nav_link__3xYzA', 'Nav_link__aBcDe', '_title_1x2yz_5', 'mui-1abcde', 'yui_3_18_1_2', 'react-select-2-input', 'uid7', '12345']) assert.equal(stable(name), false, name);
  for (const name of ['main-nav', 'section-2', 'md:flex', 'md:rtl:pl-4', 'card__title', 'card__title-2', 'hero__image1', 'promo_banner', 'promo_banner__inner', 'MuiTypography-h1', 'MuiPaper-elevation1', 'yui3-widget', 'react-select__control', 'hover:underline']) assert.equal(stable(name), true, name);
});

test('a rule names the element, not whatever has its role or one of its classes', () => {
  const window = new Window();
  const {document} = window;
  Object.assign(globalThis, {document, Element: window.Element, ShadowRoot: window.ShadowRoot, CSS: window.CSS});
  document.body.innerHTML = `
    <div role="dialog" class="newsletter promo">Join</div>
    <section id="_r_3_"><button aria-label="3 notifications" class="bell">3</button></section>
    <nav id="site-nav"><a class="mt-4">Home</a></nav>`;
  const {unique} = selectors(undefined, document as unknown as Document);
  const of = (selector: string) => unique(document.querySelector(selector) as unknown as Element);
  assert.equal(of('.newsletter'), 'div[role="dialog"].newsletter.promo');
  assert.equal(of('button'), 'body > section > button.bell');
  document.querySelector('nav')!.insertAdjacentHTML('beforeend', '<button class="bell">Ring</button>');
  assert.equal(document.querySelectorAll(of('section button')).length, 1);
  assert.equal(of('nav'), '#site-nav');
  assert.doesNotMatch(of('section'), /_r_/);
});

test('a single zap follows its card when another arrives and Undo restores its style', async () => {
  const window = new Window();
  const {document, HTMLElement, SVGElement, MutationObserver, CSSStyleSheet, Element} = window;
  Object.assign(globalThis, {document, HTMLElement, SVGElement, Element, MutationObserver, CSSStyleSheet,
    requestAnimationFrame: window.requestAnimationFrame.bind(window), cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
    getComputedStyle: window.getComputedStyle.bind(window)});
  document.body.innerHTML = '<section><div class="promo" style="display: flex">First</div></section>';
  const first = document.querySelector('div')!;
  const undo = hideRules([RULE])!;
  try {
    assert.equal(first.style.display, 'none');
    first.insertAdjacentHTML('beforebegin', '<div class="promo">New</div>');
    await window.happyDOM.waitUntilComplete();
    assert.equal(first.style.display, 'none');
    assert.equal(document.querySelector('div')!.style.display, '');
  } finally {
    undo();
  }
  assert.equal(first.style.display, 'flex');
  const restore = hideRules([RULE])!;
  assert.equal(first.style.display, 'flex');
  assert.equal(document.querySelector('div')!.style.display, '');
  restore();
  await window.happyDOM.close();
});
