import assert from 'node:assert/strict';
import {test} from 'node:test';
import {emptyNote, noteBlocks} from './document.ts';
import {changeFolders, groupNotes, openNote, matchingExcerpts, summarize, type Folder} from './library.ts';
import type {Tab} from '../platform/chrome.ts';

const note = (id: string, body: string, updated = 1) => summarize(id, {...emptyNote(), body: noteBlocks(body)}, updated);

test('rich note previews show visible text, stop early, and omit link destinations', () => {
  const summary = note('one', '## Yosemite\n- **Trail** map\n- [Day hike](https://example.org/private)');
  assert.deepEqual(summary, {id: 'one', title: '', excerpt: 'Yosemite Trail map Day hike', updated: 1});
  const long = note('two', 'x'.repeat(50000));
  assert.equal(long.excerpt.length, 160);
});

test('folder edits preserve every document and a move has a single destination', () => {
  const original: Folder[] = [{id: 'old', name: 'Places', notes: ['one', 'two']}];
  let folders = changeFolders(original, {kind: 'create', name: '  Trips ', note: 'one'});
  const id = folders[1]!.id;
  assert.deepEqual(original[0]?.notes, ['one', 'two']);
  assert.deepEqual(folders[0]?.notes, ['two']);
  assert.deepEqual(folders[1], {id, name: 'Trips', notes: ['one']});
  folders = changeFolders(folders, {kind: 'move', id, note: 'two'});
  folders = changeFolders(folders, {kind: 'move', id, note: 'one'});
  folders = changeFolders(folders, {kind: 'rename', id, name: 'Parks'});
  assert.deepEqual(folders[1], {id, name: 'Parks', notes: ['two', 'one']});
  folders = changeFolders(folders, {kind: 'move', note: 'two'});
  assert.deepEqual(folders[1]?.notes, ['one']);
  folders = changeFolders(folders, {kind: 'remove', id});
  assert.throws(() => changeFolders(folders, {kind: 'move', id, note: 'one'}), /no longer available/);
  assert.throws(() => changeFolders(folders, {kind: 'create', name: 'PLACES'}), /already exists/);
  assert.throws(() => changeFolders(folders, {kind: 'create', name: ' '}), /Enter/);
  const notes = [note('one', 'Trail'), note('two', 'Gear', 9)];
  assert.deepEqual(groupNotes({notes, folders}, '').loose.map(entry => entry.id), ['two', 'one']);
});

test('folder and excerpt searches include matching notes in most recently edited order', () => {
  const folders = [{id: 'a', name: 'Travel', notes: ['one', 'two']}];
  const notes = [note('one', 'Trail'), note('two', 'Gear', 9), {...note('three', 'Bus', 2), title: 'TRAIL map'}];
  const matches = groupNotes({notes, folders}, '  trail ');
  assert.deepEqual(matches.groups[0]?.notes, [notes[0]]);
  assert.deepEqual(matches.loose, [notes[2]]);
  assert.deepEqual(groupNotes({notes, folders}, 'Travel').groups[0]?.notes, [notes[1], notes[0]]);
  assert.deepEqual(groupNotes({notes, folders}, 'missing'), {groups: [], loose: []});
});

test('opening a note prefers this window, focuses another open copy, or creates a foreground tab', async () => {
  const calls: unknown[] = [];
  const tabs: Tab[] = [];
  const getURL = (path: string) => 'chrome-extension://aux/' + path;
  const browser = {
    runtime: {id: 'aux', getURL},
    auxBrowserPreferences: {async commitCommand({tabId, windowId}: Record<string, unknown>) {
      const spaceId = tabId === 4 || windowId === 17 ? 'work' : 'home';
      return {profileId: 'shared', spaceId, firstSpaceId: 'work', homeSpaceId: 'home'};
    }},
    extension: {inIncognitoContext: false},
    windows: {update: async (id: number) => calls.push(['window', id])},
    tabs: {
      getCurrent: async () => ({windowId: 7}),
      query: async () => tabs,
      create: async (tab: object) => calls.push(tab),
      update: async (id: number) => calls.push(['tab', id]),
    },
  };
  const id = crypto.randomUUID();
  const url = getURL('aux-desk.html#note:' + id);
  tabs.push({windowId: 7, id: 4, url}, {windowId: 7, id: 1, url: url + 'unrelated'}, {windowId: 7, id: 99, url, incognito: true});
  await openNote(browser, 'home', 12, id);
  assert.deepEqual(calls.pop(), {windowId: 12, active: true, url});
  await assert.rejects(openNote(browser, 'home', 17, id), /Space changed/);
  tabs.push({windowId: 12, id: 2, url});
  await openNote(browser, 'home', undefined, id);
  assert.deepEqual(calls.splice(0), [['tab', 2], ['window', 12]]);
  tabs.push({windowId: 7, id: 3, pendingUrl: url});
  await openNote(browser, 'home', undefined, id);
  assert.deepEqual(calls.splice(0), [['tab', 3]]);
  await openNote(browser, 'home', 7);
  assert.match(JSON.stringify(calls), /aux-desk\.html#note:[0-9a-f-]{36}/);
});

test('search finds passages past the preview and skips bodies whose summary answers the query', async () => {
  const body = 'x'.repeat(2000) + 'Trail map';
  const notes = [note('short', 'Bus'), note('long', body), note('known', 'Trail notes ' + body), note('other', 'x'.repeat(1000))];
  const reads: string[] = [];
  const signal = new AbortController().signal;
  const matches = await matchingExcerpts(notes, 'trail', async id => {
    reads.push(id);
    return {...emptyNote(), body: noteBlocks(id === 'long' ? body : 'x'.repeat(1000))};
  }, signal);
  assert.deepEqual(reads, ['long', 'other']);
  assert.equal(matches[3], notes[3]);
  assert.match(matches[1]!.excerpt, /Trail map/);
  assert.doesNotMatch(notes[1]!.excerpt, /Trail map/);
});
