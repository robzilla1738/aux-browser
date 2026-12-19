import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Window} from 'happy-dom';

test('Add releases a dismissed hover without losing its parent or a later visit, and meetings always open separately', async t => {
  const page = new Window({url: 'https://aux.test/aux-desk.html#add:18:7'});
  t.after(() => page.close());
  page.document.body.innerHTML = '<div id="root"></div>';
  const created = Promise.withResolvers<object>();
  const tab = {id: 18, key: 'one', title: 'Canyonlands', url: 'https://example.org/', split: 'pair', join: true};
  const children: {section: string; close(): void}[] = [];
  const chrome = {
    runtime: {getURL: (path: string) => page.location.origin + '/' + path},
    tabs: {async create(details: object) { created.resolve(details); }},
    auxAccount: {async getProfileContext() { return {boundAccountId: 11}; }},
    auxBrowserPreferences: {
      async commitCommand({kind, operation, section, windowId}: {kind: string; operation: string; section: string; windowId: number}) {
        if (kind === 'chatSpace') {
          assert.equal(windowId, 7);
          return {profileId: 'shared', spaceId: 'test', homeSpaceId: 'personal', firstSpaceId: 'test'};
        }
        if (operation === 'snapshot') return {
          available: true, space: 'test', active: 18, canAppend: true,
          tabs: [tab, {...tab, id: 19, key: 'two'}],
          items: ['little', 'widget'].map(key => ({key, label: key, enabled: true})),
        };
        if (!section) return {success: true};
        return new Promise(resolve => children.push({
          section, close: () => resolve({success: true, dismissed: true}),
        }));
      },
    },
  };
  Object.assign(globalThis, {window: page, document: page.document, location: page.location,
    chrome, Element: page.Element, BroadcastChannel: class { postMessage() {} }});
  Object.defineProperty(globalThis, 'localStorage', {value: page.localStorage, configurable: true});
  await import('./main.ts');
  const settle = () => new Promise(resolve => setImmediate(resolve));
  await settle();
  const tools = page.document.querySelector('[data-section=tools]')!;
  const windows = page.document.querySelector('[data-section=windows]')!;
  let pending: (() => void) | undefined;
  Object.assign(page, {
    setTimeout(fn: () => void) { pending = fn; return 1; },
    clearTimeout() { pending = undefined; },
  });
  const over = (row: typeof tools) => {
    row.dispatchEvent(new page.PointerEvent('pointermove', {bubbles: true, pointerType: 'mouse'}));
    pending?.();
  };
  over(tools);
  const cross = () => {
    const move = new page.PointerEvent('pointermove', {bubbles: true, pointerType: 'mouse'});
    Object.defineProperties(move, {movementX: {value: 7}, movementY: {value: -1}});
    windows.dispatchEvent(move);
    return pending;
  };
  const firstDwell = cross();
  assert.ok(firstDwell);
  assert.notEqual(cross(), firstDwell);
  page.document.querySelector('.menu')!.dispatchEvent(new page.PointerEvent('pointerleave'));
  assert.equal(pending, undefined);
  assert.deepEqual(children.map(child => child.section), ['tools']);
  over(windows);
  over(tools);
  assert.deepEqual(children.map(child => child.section), ['tools', 'windows', 'tools']);
  children[0]!.close();
  children[1]!.close();
  await settle();
  assert.equal(tools.getAttribute('aria-expanded'), 'true');
  children[2]!.close();
  await settle();
  assert.equal(tools.getAttribute('aria-expanded'), 'false');
  assert.equal(page.closed, false);
  over(tools);
  assert.equal(children.length, 4);
  children[3]!.close();
  await settle();
  page.document.querySelector('button[aria-label="Meeting Brain"]')!.dispatchEvent(new page.MouseEvent('click'));
  assert.deepEqual(await created.promise, {windowId: 7, openerTabId: 18, url: 'https://aux.test/aux-app.html#/u/11/audio-brain', active: true});
});
