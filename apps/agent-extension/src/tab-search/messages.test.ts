import assert from 'node:assert/strict';
import {test} from 'node:test';
import {chatShownAt} from '../chat/keys/remote.ts';
import type {CommandContext} from './context.ts';
import {highlights, messageAddress, type MessageHit} from './messages.ts';
import {buildSections, type Sources} from './sections.ts';
import {translator} from './strings.ts';

const english = translator(() => '');
const SELF = 'auxextensionid';
const hit: MessageHit = {chatId: 'c1', title: 'Daemon start', turnId: 't4', role: 'assistant', snippet: 'The Daemon takes four seconds to start', updatedAt: 0};

const sources = (more: Partial<Sources>, mode: CommandContext['mode'] = 'new-tab'): Sources => ({
  context: {success: true, paletteDocumentId: 'doc', mode, generation: 'g1', nativeInput: {active: false}, windowId: 1, incognito: false, commands: [], windowTabIds: []} as unknown as CommandContext,
  tabs: [],
  closed: [],
  extensions: [],
  bookmarks: [],
  history: [],
  chats: undefined,
  extensionId: SELF,
  now: 0,
  ...more,
});
const sectionsFor = (query: string, given: Sources) => buildSections(query, given, english);

test('the words found are lit where they stand, without regard to case, overlaps joined', () => {
  assert.deepEqual(highlights(hit.snippet, 'daemon start'), [[4, 10], [33, 38]]);
  assert.deepEqual(highlights('startstart', 'start tart'), [[0, 10]]);
  assert.deepEqual(highlights('nothing here', 'daemon'), []);
});

test('a message opens its chat at the message, and agent activity opens the chat', () => {
  assert.equal(messageAddress(SELF, 1, hit, 'daemon'), `chrome-extension://${SELF}/aux-app.html#/u/1/tasks/c1?turnId=t4&role=assistant&q=daemon`);
  assert.equal(messageAddress(SELF, 1, {...hit, role: 'activity'}, 'daemon'), `chrome-extension://${SELF}/aux-app.html#/u/1/tasks/c1`);
});

test('"In messages" lists each hit with its passage lit, and holds its place while it looks', () => {
  const [row] = sectionsFor('daemon', sources({messages: {accountId: 1, hits: [hit]}})).find(section => section.id === 'aux-messages')!.items;
  assert.equal(row!.kind, 'aux-message');
  assert.equal(row!.subtitle, hit.snippet);
  assert.deepEqual(row!.marks, [[4, 10]]);
  const looking = sectionsFor('daemon', sources({messages: {accountId: 1, hits: [], isSearching: true}})).find(section => section.id === 'aux-messages');
  assert.deepEqual({isLoading: looking?.isLoading, items: looking?.items.length}, {isLoading: true, items: 0});
});

test('a pasted link leads the list with what it names, ahead of opening it as an address', () => {
  const listed = sectionsFor('aux://chat/n_7Hc2kQ9x', sources({pasted: {accountId: 1, pasted: {kind: 'chat', id: 'n_7Hc2kQ9x', title: 'Ship it'}}}));
  assert.equal(listed[0]!.id, 'aux-pasted');
  assert.equal(listed[0]!.items[0]!.title, 'Ship it');
  const project = sectionsFor('aux://project/p1', sources({pasted: {accountId: 1, pasted: {kind: 'project', id: 'p1', title: 'aux-web'}}}))[0]!.items[0]!;
  assert.ok(project.kind === 'chat' && project.isProject && project.url.endsWith('#/u/1/projects/p1'));
});

test('the chat in front leads the commands with its actions and its menu, and is found by name elsewhere', () => {
  const chatActions = {pageId: 'p', chatId: 'c1', title: 'Chat', actions: [{id: 'commit' as const, title: 'Commit', chord: 'Alt+Command+K'}], menu: [{key: 'Delete', label: 'Delete', isDestructive: true}]};
  const commands = sectionsFor('', sources({chatActions}, 'commands'));
  assert.equal(commands[0]!.id, 'aux-chat-actions');
  assert.deepEqual(commands[0]!.items.map(item => item.kind === 'aux-chat-action' && [item.title, item.action ?? item.menuKey, item.chord ?? item.isDestructive]), [['Commit', 'commit', 'Alt+Command+K'], ['Delete', 'Delete', true]]);
  assert.deepEqual(sectionsFor('comm', sources({chatActions})).find(section => section.id === 'aux-chat-actions')?.items.map(item => item.title), ['Commit']);
  assert.equal(sectionsFor('', sources({})).some(section => section.id === 'aux-chat-actions'), false);
});

test('the chat a tab shows is read from Aux’s own chat page only', () => {
  assert.equal(chatShownAt(`chrome-extension://${SELF}/aux-app.html#/u/1/tasks/c%201?turnId=x`, SELF), 'c 1');
  assert.equal(chatShownAt(`chrome-extension://${SELF}/main.html#/u/1/tasks/c1`, SELF), 'c1');
  assert.equal(chatShownAt(`chrome-extension://${SELF}/aux-app.html#/u/1/tasks/new`, SELF), undefined);
  assert.equal(chatShownAt(`chrome-extension://other/aux-app.html#/u/1/tasks/c1`, SELF), undefined);
  assert.equal(chatShownAt('https://example.com/#/u/1/tasks/c1', SELF), undefined);
});
