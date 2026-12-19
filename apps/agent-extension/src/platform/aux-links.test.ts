import assert from 'node:assert/strict';
import {test} from 'node:test';
import {auxLink, namedByPaste, parseAuxLink} from './aux-links.ts';

test('aux:// links name a chat, a Project or a session to continue', () => {
  assert.deepEqual(parseAuxLink('aux://chat/n_Ab3-x'), {kind: 'chat', id: 'n_Ab3-x'});
  assert.deepEqual(parseAuxLink(' aux://project/atlas '), {kind: 'project', id: 'atlas'});
  assert.deepEqual(parseAuxLink('aux://continue?tool=claude&session=0f9c'), {kind: 'continue', tool: 'claude', session: '0f9c', folder: undefined});
  assert.deepEqual(parseAuxLink('aux://continue?folder=%2FUsers%2Fme%2Fsite'), {kind: 'continue', tool: '', session: undefined, folder: '/Users/me/site'});
  assert.equal(parseAuxLink(auxLink('chat', 'r_1'))?.kind, 'chat');
});

test('anything else is not an Aux link', () => {
  for (const text of ['https://withaux.com/chat/1', 'aux://chat/', 'aux://chat/a/b', 'aux://tab/1', 'aux://chat/a%20b', 'aux://continue/x', 'not a link'])
    assert.equal(parseAuxLink(text), undefined, text);
});

test('a pasted bare chat ID reads as that chat; ordinary words do not', () => {
  assert.deepEqual(namedByPaste('n_9f8e7d6c5b4a'), {kind: 'chat', id: 'n_9f8e7d6c5b4a'});
  assert.equal(namedByPaste('refactor'), undefined);
  assert.equal(namedByPaste('fix the build'), undefined);
});
