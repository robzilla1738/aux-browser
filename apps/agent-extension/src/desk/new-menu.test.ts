import {test} from 'node:test';
import assert from 'node:assert/strict';
import {isSection, newMenu, type NativeItem} from './new-menu.ts';

const native = ['tab','little','split','stacked','chat','terminal','space','folder','live','widget']
  .map(key => ({key, label: key === 'live' ? 'New Live Folder' : 'New ' + key, enabled: key !== 'stacked', shortcut: key === 'tab' ? '⌘T' : ''}));
const tabs = [{title: 'Canyonlands', url: 'https://www.nps.gov/cany/', key: 'a', id: 1, join: true, split: ''}];

test('every hover panel contains only the live items for its own group', () => {
  const groups = {
    windows: ['tab', 'little', 'split', 'stacked'],
    tools: ['chat', 'terminal', 'widget'],
    organize: ['space', 'folder', 'live'],
    tabs: ['Canyonlands'],
  };
  for (const [key, names] of Object.entries(groups)) {
    assert.ok(isSection(key));
    const panel = newMenu(native, tabs, true, '', key);
    assert.equal(panel.length, 1);
    assert.deepEqual(panel[0]?.entries.map(entry =>
      entry.type === 'native' ? entry.item.key : entry.type === 'tab' ? entry.tab.title : undefined), names);
  }
  assert.ok(!isSection(undefined) && !isSection('other'));
});

test('footer preserves side-by-side actions and every native command in exactly one submenu', () => {
  const main = newMenu(native, tabs, true, '');
  assert.equal(main[0]?.label, 'Open side by side');
  assert.deepEqual(main[0]?.entries.map(action => action.type === 'create' && action.key),
    ['blank', 'chat', 'note', 'agent', 'routine']);
  const actual: NativeItem[] = [];
  assert.equal(main[1]!.entries[0]?.type, 'create');
  for (const link of main[1]!.entries.slice(1)) {
    assert.equal(link.type, 'section');
    const entries = newMenu(native, tabs, true, '', link.key).flatMap(group => group.entries);
    if (link.key === 'tabs') assert.deepEqual(entries, [{type: 'tab', tab: tabs[0]}]);
    for (const row of entries) if (row.type === 'native') actual.push(row.item);
  }
  const compare = (a: NativeItem, b: NativeItem) => a.key.localeCompare(b.key);
  assert.deepEqual(actual.sort(compare), [...native].sort(compare));
});

test('Add searches all groups and open tabs, including URLs, while scoped search stays local', () => {
  assert.deepEqual(newMenu(native, tabs, false, '  LIVE ').flatMap(group => group.entries),
    [{type: 'native', item: native[8], icon: 'live'}]);
  assert.deepEqual(newMenu(native, tabs, true, 'NPS.GOV')[0]?.entries, [{type: 'tab', tab: tabs[0]}]);
  assert.deepEqual(newMenu(native, tabs, true, 'NPS.GOV', 'organize'), []);
  assert.equal(newMenu(native, tabs, true, 'browser task')[0]?.entries[0]?.type, 'create');
  assert.deepEqual(newMenu(native.filter(item => item.key !== 'live'), tabs, false, 'live'), []);
});

test('hides empty groups and makes the separate-tab fallback visible', () => {
  const result = newMenu([], [], false, '');
  assert.equal(result.length, 1);
  assert.equal(result[0]?.label, 'Opens in a separate tab');
});

test('Return on a folder search targets New Folder, including inside Spaces & folders', () => {
  for (const scope of [undefined, 'organize'] as const) {
    const results = newMenu(native, tabs, true, ' Folder ', scope).flatMap(group => group.entries);
    assert.deepEqual(results.map(row => row.type === 'native' && row.item.key), ['folder', 'live']);
  }
  const chats = newMenu(native, tabs, true, 'chat').flatMap(group => group.entries);
  assert.deepEqual(chats.map(row => row.type === 'native' ? row.item.key : row.type), ['create', 'chat']);
  assert.deepEqual(newMenu(native, tabs, true, 'windows')[0]?.entries.map(row => row.type), ['section']);
});

test('Open tabs exposes the current split and minimized pages without duplicating a lone tab', () => {
  const active = {...tabs[0]!, title: 'Park map', split: 'pair', key: 'p', id: 2};
  const other = {...active, title: 'Hikes', key: 'h', id: 3};
  const saved = {...active, title: 'Reservations', split: '', key: 'r', id: 4};
  const split = {visible: [active, other], parked: [saved]};
  const open = newMenu([], tabs, true, '', 'tabs', split);
  assert.deepEqual(open[0]?.entries.map(e => e.type), ['pane', 'pane', 'pane', 'tab']);
  assert.deepEqual(newMenu([], [], true, 'minimize', 'tabs', split), []);
  assert.deepEqual(newMenu([], [], true, 'restore', 'tabs', split)[0]?.entries, [{type: 'pane', tab: saved}]);
  assert.equal(newMenu([], [], true, '', 'tabs', {visible: [active], parked: []}).length, 0);
  assert.equal(newMenu([], [], true, '', 'tabs', {visible: [active], parked: [saved]})[0]?.entries.length, 1);
});

test('Meeting Brain is a separate tab from pages and splits and searchable as Recordings', () => {
  for (const split of [true, false]) {
    const menu = (input: string) => newMenu(native, tabs, split, input);
    for (const query of ['', 'transcribe', 'meeting', 'recordings']) {
      const matches = menu(query).filter(group => group.entries.some(item => item.type === 'create' && item.key === 'meeting'));
      assert.equal(matches.length, 1);
      assert.notEqual(matches[0]?.label, 'Open side by side');
    }
  }
});
