import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Window} from 'happy-dom';
import type {Snapshot} from './workspace.ts';

test('Split updates keep tab identities without adding an editor or a second group to the sidebar', async t => {
  const page = new Window({url: 'https://aux.test/aux-desk.html#sidebar:7'});
  t.after(() => page.close());
  page.document.body.innerHTML = '<div id="root"></div>';
  const tab = {id: 1, key: 'one', title: 'New Tab', url: 'chrome://newtab/', split: '', join: false};
  const state: Snapshot = {space: 'test', active: 1, tabs: [tab]};
  const calls: string[] = [];
  let refresh: () => void;
  const chrome = {
    runtime: {getURL: (path: string) => page.location.origin + '/' + path},
    tabs: {onUpdated: {addListener(fn: () => void) { refresh = fn; }}},
    auxBrowserPreferences: {async commitCommand({operation}: {operation: string}) {
      calls.push(operation);
      return {...state, available: true};
    }},
  };
  Object.assign(globalThis, {
    window: page, document: page.document, location: page.location, chrome,
    BroadcastChannel: class { postMessage() {} },
  });
  Object.defineProperty(globalThis, 'localStorage', {value: page.localStorage, configurable: true});
  await import('./main.ts');
  const settle = () => new Promise(resolve => setImmediate(resolve));
  await settle();
  assert.equal(page.document.getElementById('root')!.childElementCount, 0);
  assert.equal(page.localStorage.length, 0);
  tab.split = 'pair';
  state.tabs.push({...tab, key: 'two', id: 2, title: 'Arches'});
  refresh!();
  await settle();
  assert.equal(page.document.getElementById('root')!.childElementCount, 0);
  assert.deepEqual(calls, ['snapshot', 'snapshot']);
  for (const key of ['one','two']) {
    const saved = JSON.parse(page.localStorage.getItem('aux.desk.v1:test:' + key)!);
    assert.deepEqual(saved.visible, ['one', 'two']);
  }
});
