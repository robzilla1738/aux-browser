import assert from 'node:assert/strict';
import path from 'node:path';
import {after, test} from 'node:test';
import {Window} from 'happy-dom';
import type {ViteDevServer} from 'vite';

const browser = new Window({url: 'http://localhost/'});
for (const name of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'getComputedStyle', 'matchMedia', 'requestAnimationFrame', 'cancelAnimationFrame'] as const)
  Object.defineProperty(globalThis, name, {value: name === 'window' ? browser : browser[name as 'document'], configurable: true, writable: true});
Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});

let vite: ViteDevServer;
let act: typeof import('react').act;
let draw: (text: string | string[], isStreaming?: boolean, isSameReply?: boolean) => Promise<void>;
let unmount = () => {};

// The browser a chat page has: Little Aux, tabs beside the current one and the clipboard, each recording what it was asked.
let opened: string[] = [];
let copied: string[] = [];
Object.assign(globalThis, {chrome: {auxBrowserPreferences: {openInLittleAux: async (url: string) => void opened.push(`mini ${url}`)}, tabs: {query: async () => [{id: 7, windowId: 3, index: 4}], create: async (tab: {url: string; active: boolean}) => void opened.push(`${tab.active ? 'front' : 'behind'} ${tab.url}`)}}});
Object.defineProperty(browser.navigator, 'clipboard', {value: {writeText: async (text: string) => void copied.push(text)}, configurable: true});
/** What the presses in `run` opened. */
const openedBy = async (run: () => unknown) => {
  opened = [];
  await act(async () => void run());
  return opened;
};
const press = (target: unknown, type: 'click' | 'auxclick' | 'contextmenu', init: {button?: number; metaKey?: boolean; shiftKey?: boolean; clientX?: number; clientY?: number} = {}) => (target as Element).dispatchEvent(new browser.MouseEvent(type, {bubbles: true, cancelable: true, ...init}) as unknown as Event);
const key = (target: unknown, name: string) => act(async () => void (target as Element).dispatchEvent(new browser.KeyboardEvent('keydown', {key: name, bubbles: true, cancelable: true}) as unknown as Event));
const one = <T = HTMLElement>(selector: string) => browser.document.querySelector(selector) as unknown as T;
const menuRows = () => [...browser.document.querySelectorAll('.chat-link-menu [role="menuitem"]')].map(row => row.textContent);

// Set up as the file loads: node:test counts a top-level before() against the first test's timeout.
{
  const {createServer} = await import('vite');
  vite = await createServer({configFile: false, root: path.join(import.meta.dirname, '../../..'), appType: 'custom', logLevel: 'error', server: {middlewareMode: true, hmr: false, ws: false}, optimizeDeps: {noDiscovery: true, include: []}});
  const {default: MarkdownRenderer} = (await vite.ssrLoadModule('/src/chat/view/MarkdownRenderer.tsx')) as typeof import('./MarkdownRenderer.tsx');
  const {CitationSourcesContext} = (await vite.ssrLoadModule('/src/chat/view/citation-context.ts')) as typeof import('./citation-context.ts');
  const react = await import('react');
  const {createRoot} = await import('react-dom/client');
  act = react.act;
  const root = createRoot(browser.document.body.appendChild(browser.document.createElement('div')) as unknown as HTMLElement);
  unmount = () => act(() => root.unmount());
  const sources = {s1: {id: 's1', url: 'https://www.cp.pt/trains', title: 'Lisbon to Porto timetable', excerpt: 'Trains leave hourly.'}, s2: {id: 's2', url: 'https://example.com/b', title: 'Fares'}};
  // Each draw is a reply of its own: nothing a test opened or turned is left for the next.
  let draws = 0;
  draw = async (text, isStreaming = false, isSameReply = false) => act(async () => root.render(react.createElement(CitationSourcesContext, {value: sources, key: isSameReply ? draws : ++draws}, (Array.isArray(text) ? text : [text]).map((reply, index) => react.createElement(MarkdownRenderer, {key: index, text: reply, isStreaming})))));
}
after(() => (unmount(), vite.close()));

test('a citation draws its text and a chip of its first source’s site with +N; Space on it shows the card; unknown refs leave the text alone', async () => {
  await draw('Trains run <citation refs="s1,s2">every hour</citation>. Fares <citation refs="zz">vary</citation>.');
  const chip = one<HTMLButtonElement>('.chat-citation__chip');
  assert.deepEqual([browser.document.body.textContent?.includes('every hour'), chip.textContent, chip.getAttribute('aria-label'), chip.getAttribute('aria-expanded'), browser.document.querySelectorAll('.chat-citation').length, browser.document.body.textContent?.includes('vary')], [true, 'cp.pt+1', '2 citation sources', 'false', 1, true]);
  await key(chip, ' ');
  assert.deepEqual([one('.chat-citation__title')?.textContent, one('.chat-citation__source')?.getAttribute('href'), chip.getAttribute('aria-expanded')], ['Lisbon to Porto timetable', 'https://www.cp.pt/trains', 'true']);
  await act(async () => one('[aria-label="Next source"]').click());
  assert.equal(one('.chat-citation__title')?.textContent, 'Fares');
  await key(chip, 'Escape');
  assert.deepEqual([one('.chat-citation__card'), chip.getAttribute('aria-expanded')], [null, 'false'], 'Escape closes the card');
  await key(chip, 'ArrowDown');
  await key(chip, 'ArrowDown');
  assert.ok(one('.chat-citation__card'), '↓ opens the card and leaves it open');
  await key(chip, ' ');
  assert.equal(one('.chat-citation__card'), null, 'Space closes it again');
});

test('the card opens as the focus reaches its chip by key, and not when the focus comes back from the card', async () => {
  await draw('Trains run <citation refs="s1,s2">every hour</citation>.');
  const chip = one<HTMLButtonElement>('.chat-citation__chip');
  await act(async () => chip.focus());
  assert.ok(one('.chat-citation__card'));
  await act(async () => one('[aria-label="Next source"]').focus());
  await key(one('[aria-label="Next source"]'), 'Escape');
  assert.deepEqual([one('.chat-citation__card'), browser.document.activeElement === (chip as unknown)], [null, true]);
  await act(async () => chip.blur());
});

test('a press on the chip or the card opens the source the card shows: in Little Aux, or as a tab with the browser’s modifiers and the middle button', async () => {
  await draw('Trains run <citation refs="s1,s2">every hour</citation>.');
  const chip = one<HTMLButtonElement>('.chat-citation__chip');
  assert.deepEqual(await openedBy(() => chip.click()), ['mini https://www.cp.pt/trains'], 'a card never turned shows the first source');
  assert.deepEqual(await openedBy(() => press(chip, 'click', {metaKey: true})), ['behind https://www.cp.pt/trains']);
  assert.deepEqual(await openedBy(() => press(chip, 'click', {metaKey: true, shiftKey: true})), ['front https://www.cp.pt/trains']);
  assert.deepEqual(await openedBy(() => press(chip, 'auxclick', {button: 1})), ['behind https://www.cp.pt/trains']);
  assert.deepEqual(await openedBy(() => press(chip, 'auxclick', {button: 2})), [], 'the right button opens nothing by itself');
  await key(chip, ' ');
  assert.deepEqual(await openedBy(() => one('[aria-label="Next source"]').click()), [], 'turning the card opens nothing');
  assert.deepEqual(await openedBy(() => chip.click()), ['mini https://example.com/b'], 'the chip opens the source its card is turned to');
  assert.equal(one('.chat-citation__card'), null, 'and the card is put away');
  await key(chip, ' ');
  const click = new browser.MouseEvent('click', {bubbles: true, cancelable: true});
  assert.deepEqual(await openedBy(() => one('.chat-citation__source').dispatchEvent(click as unknown as Event)), ['mini https://example.com/b']);
  assert.deepEqual([click.defaultPrevented, one('.chat-citation__card')], [true, null], 'the card’s own link is not followed as well');
  await key(chip, ' ');
  assert.deepEqual(await openedBy(() => press(one('.chat-citation__card'), 'auxclick', {button: 1, shiftKey: true})), ['front https://example.com/b'], 'the card’s edge is the card');
});

test('a right-click on a chip opens the menu of its source: Little Aux, a new tab, Copy link; Escape closes it', async () => {
  await draw('Trains run <citation refs="s1">every hour</citation>.');
  const chip = one<HTMLButtonElement>('.chat-citation__chip');
  await key(chip, ' ');
  const menu = new browser.MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: 40, clientY: 60});
  await act(async () => void chip.dispatchEvent(menu as unknown as Event));
  assert.deepEqual([menu.defaultPrevented, menuRows(), browser.document.activeElement === (one('.chat-link-menu') as unknown), one('.chat-citation__card') !== null], [true, ['Open in Little Aux', 'Open in new tab', 'Copy link'], true, true], 'the menu takes the focus and the card stays');
  await key(one('.chat-link-menu'), 'ArrowDown');
  await key(browser.document.activeElement, 'ArrowDown');
  assert.equal(browser.document.activeElement?.textContent, 'Open in new tab');
  assert.deepEqual(await openedBy(() => (browser.document.activeElement as unknown as HTMLElement).click()), ['front https://www.cp.pt/trains']);
  assert.deepEqual([one('.chat-link-menu'), one('.chat-citation__card')], [null, null], 'opening closes the menu and the card');
  await act(async () => void press(chip, 'contextmenu'));
  await key(one('.chat-link-menu'), 'Escape');
  assert.equal(one('.chat-link-menu'), null);
  await act(async () => void press(chip, 'contextmenu'));
  await act(async () => void browser.document.body.dispatchEvent(new browser.Event('pointerdown', {bubbles: true})));
  assert.equal(one('.chat-link-menu'), null, 'a press outside closes it');
});

test('a link in the reply opens as a source does, while the text streams too, in a list and in a table; its menu copies its address', async () => {
  for (const isStreaming of [false, true]) {
    await draw('See [the timetable](https://www.cp.pt/trains), or:\n\n- [fares](https://example.com/fares)\n\n| Line | Page |\n|---|---|\n| North | [north](https://example.com/north) |\n', isStreaming);
    const links = [...browser.document.querySelectorAll('a[data-streamdown="link"]')];
    assert.deepEqual(links.map(link => link.getAttribute('href')), ['https://www.cp.pt/trains', 'https://example.com/fares', 'https://example.com/north']);
    const click = new browser.MouseEvent('click', {bubbles: true, cancelable: true});
    assert.deepEqual(await openedBy(() => links[0]!.dispatchEvent(click)), ['mini https://www.cp.pt/trains'], `streaming: ${isStreaming}`);
    assert.equal(click.defaultPrevented, true, 'the browser does not open it as well');
    assert.deepEqual(await openedBy(() => press(links[1], 'click', {metaKey: true})), ['behind https://example.com/fares']);
    assert.deepEqual(await openedBy(() => press(links[2], 'auxclick', {button: 1})), ['behind https://example.com/north']);
    assert.deepEqual(await openedBy(() => press(links[2], 'click', {shiftKey: true})), ['front https://example.com/north']);
  }
  await act(async () => void press(one('a[data-streamdown="link"]'), 'contextmenu'));
  assert.deepEqual(menuRows(), ['Open in Little Aux', 'Open in new tab', 'Copy link']);
  copied = [];
  await act(async () => (browser.document.querySelectorAll('.chat-link-menu [role="menuitem"]')[2] as unknown as HTMLElement).click());
  assert.deepEqual([copied, menuRows().at(-1)], [['https://www.cp.pt/trains'], 'Link copied'], 'with no toaster on the page the row says so');
  await act(async () => void (await new Promise(resolve => setTimeout(resolve, 1_300))));
  assert.equal(one('.chat-link-menu'), null, 'then the menu closes');
});

test('a link stays the element it was while its reply streams on, so a press begun on it lands and its open menu stays', async () => {
  const start = 'The timetable is on [the operator’s site](https://www.cp.pt/trains), and';
  await draw(start, true);
  const link = one('a[data-streamdown="link"]');
  await act(async () => void press(link, 'contextmenu'));
  await draw(`${start} the fares are on [another](https://example.com/fares`, true, true);
  const finished = `${start} the fares are on [another](https://example.com/fares) page.\n\nA second paragraph.`;
  await draw(finished, true, true);
  assert.deepEqual([one('a[data-streamdown="link"]') === link, menuRows().length, browser.document.querySelectorAll('a[data-streamdown="link"]').length], [true, 3, 2]);
  await draw(finished, false, true);
  assert.ok(one('a[data-streamdown="link"]') === link, 'the link stays mounted when the last token settles');
  assert.equal(menuRows().length, 3, 'its menu stays open');
  assert.deepEqual(await openedBy(() => link.click()), ['mini https://www.cp.pt/trains']);
});

test('an address that is not a web page’s keeps the browser’s handling: no press is taken and it has no menu', async () => {
  await draw('Write to [us](mailto:hello@example.com).');
  const link = one('a[data-streamdown="link"]');
  const click = new browser.MouseEvent('click', {bubbles: true, cancelable: true}), menu = new browser.MouseEvent('contextmenu', {bubbles: true, cancelable: true});
  assert.deepEqual(await openedBy(() => (link.addEventListener('click', event => event.preventDefault(), {once: true}), link.dispatchEvent(click as unknown as Event), link.dispatchEvent(menu as unknown as Event))), []);
  assert.deepEqual([link.getAttribute('href'), menu.defaultPrevented, one('.chat-link-menu')], ['mailto:hello@example.com', false, null]);
});

test('the card opens once the pointer rests on its chip and closes after a grace that reaching the card cancels', async t => {
  await draw('Trains run <citation refs="s1">every hour</citation>.');
  t.mock.timers.enable({apis: ['setTimeout']});
  const chip = browser.document.querySelector('.chat-citation__chip')!;
  const move = (type: 'mouseover' | 'mouseout', target: unknown, other: unknown) => act(async () => void (target as Element).dispatchEvent(new browser.MouseEvent(type, {bubbles: true, relatedTarget: other as never}) as unknown as Event));
  const advance = (ms: number) => act(async () => void t.mock.timers.tick(ms));
  const isOpen = () => browser.document.querySelector('.chat-citation__card') !== null;
  await move('mouseover', chip, browser.document.body);
  await advance(119);
  assert.equal(isOpen(), false, 'a pointer passing over does not open it');
  await move('mouseout', chip, browser.document.body);
  await advance(150);
  assert.equal(isOpen(), false, 'leaving before it opens cancels the pending open');
  await move('mouseover', chip, browser.document.body);
  await advance(120);
  assert.equal(isOpen(), true);
  await move('mouseout', chip, browser.document.body);
  await advance(149);
  assert.equal(isOpen(), true, 'it stays through the grace');
  await move('mouseover', browser.document.querySelector('.chat-citation__card')!, browser.document.body);
  await advance(150);
  assert.equal(isOpen(), true, 'reaching the card keeps it');
  await move('mouseout', browser.document.querySelector('.chat-citation__card')!, browser.document.body);
  await advance(149);
  assert.equal(isOpen(), true, 'the card has the same grace');
  await advance(1);
  assert.equal(isOpen(), false);
});

test('the private-use form draws a chip after the text', async () => {
  await draw('Hourly trains.citation refs="s1"');
  assert.equal(browser.document.querySelector('.chat-citation__chip')?.textContent, 'cp.pt');
});

test('footnotes and their backlinks stay in the right reply through completion', async () => {
  const replies = ['First', 'Second'].map(name => `${name}[^café] and again[^café].\n\n[^café]: ${name} note.`);
  await draw(replies, true);
  const hash = browser.location.hash;
  for (const streaming of [true, false]) {
    await draw(replies, streaming, true);
    const ids = [...browser.document.querySelectorAll('.chat-markdown [id]')].map(node => node.id);
    assert.equal(new Set(ids).size, ids.length);
    for (const reply of browser.document.querySelectorAll('.chat-markdown')) {
      const links = [...reply.querySelectorAll('a')];
      const refs = links.filter(link => link.hasAttribute('data-footnote-ref'));
      const backs = links.filter(link => link.hasAttribute('data-footnote-backref'));
      const note = reply.querySelector('[data-footnotes] li')!;
      const heading = reply.querySelector('[data-footnotes] h2')!;
      assert.equal(refs.length, 2, reply.innerHTML);
      assert.equal(backs.length, 2);
      for (const [index, ref] of refs.entries()) {
        assert.equal(ref.getAttribute('aria-describedby'), heading.id);
        for (const [link, destination] of [[ref, note], [backs[index]!, ref]] as const) {
          assert.equal(decodeURIComponent(link.hash.slice(1)), destination.id);
          assert.equal(link.target, '_self');
          assert.deepEqual(await openedBy(() => link.click()), []);
          assert.ok(browser.document.activeElement === destination);
          assert.equal(browser.location.hash, hash);
        }
      }
    }
  }
});

test('historical replies mount in static mode while still isolating footnotes per reply', async () => {
  const replies = ['First', 'Second'].map(name => `${name}[^café] paragraph.\n\nSecond block.\n\n[^café]: ${name} note.`);
  await draw(replies, false);
  const ids = [...browser.document.querySelectorAll('.chat-markdown [id]')].map(node => node.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const reply of browser.document.querySelectorAll('.chat-markdown')) {
    const ref = reply.querySelector('a[data-footnote-ref]') as unknown as HTMLAnchorElement;
    const note = reply.querySelector('[data-footnotes] li')!;
    assert.equal(decodeURIComponent(ref.hash.slice(1)), note.id);
  }
});

test('a reply that starts without citations keeps link identity when a citation arrives mid-stream', async () => {
  const intro = 'See [the operator](https://www.cp.pt/trains) for schedules.\n\n';
  await draw(intro, true);
  const link = one('a[data-streamdown="link"]');
  const withCitation = `${intro}Trains run <citation refs="s1">every hour</citation>.`;
  await draw(withCitation, true, true);
  assert.equal(one('a[data-streamdown="link"]'), link, 'existing link DOM node stays mounted');
  assert.equal(browser.document.querySelector('.chat-citation__chip')?.textContent, 'cp.pt');
  await draw(withCitation, false, true);
  assert.equal(one('a[data-streamdown="link"]'), link, 'existing link DOM node stays mounted at completion');
  assert.equal(browser.document.querySelector('.chat-citation__chip')?.textContent, 'cp.pt');
});

test('streaming and settled citations repair the provider prefix and keep prices out of math', async () => {
  await draw('Price <航citation refs="s', true);
  assert.equal(one('.chat-markdown').textContent?.trim(), 'Price');
  for (const streaming of [true, false]) {
    await draw('Price <航citation refs="s1">$47,404.68–$48,661.10</citation>', streaming, true);
    assert.equal(one('.chat-citation__chip')?.textContent, 'cp.pt');
    assert.ok(one('.chat-markdown').textContent?.includes('$47,404.68–$48,661.10'));
    assert.equal(one('.katex'), null);
  }
});
