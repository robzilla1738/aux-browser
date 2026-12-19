import assert from 'node:assert/strict';
import {test} from 'node:test';
import {TextSelection} from '@tiptap/pm/state';
import {paneContext} from './chat.ts';
import {deskPrompt, deskScope, parseDraft} from './context.ts';
import {notesForRequest} from './storage.ts';
import {emptyNote, editNote, mergeNote, noteBlocks, noteText, safeLink} from './document.ts';
import {asDocument, noteState, remoteChange} from './editor.ts';

const note = (body: string) => ({title: 'Observations', body: noteBlocks(body), revision: 3});

test('the stable home keeps its old keys and other Spaces have disjoint note and draft prefixes', () => {
  const home = deskScope(42, 'personal', 'personal');
  assert.equal(home, '42');
  const prefixes = ['work', 'work.team', 'work%2Eteam', 'personal', 'a/b'].map(space => deskScope('42', space, 'personal') + '.');
  for (const [i, prefix] of prefixes.entries()) {
    assert.ok(prefixes.every((other, j) => i === j || !other.startsWith(prefix)));
  }
  assert.notEqual(deskScope(42, 'work', 'personal'), deskScope(43, 'work', 'personal'));
  assert.throws(() => deskScope(42, '', ''), /identify this Space/);
});

test('Desk context includes only the given tab targets and notes from this extension', () => {
  const root = 'chrome-extension://aux/aux-desk.html#note:';
  const id = 'b015ef69-aec3-411e-9916-724070720580';
  const url = 'https://example.org/document';
  const panes = [root + id, root + 'invalid', 'chrome-extension://other/aux-desk.html#note:' + id,
    'chrome://settings/', url, url, 'chrome-extension://aux/aux-app.html#/u/1/tasks/new'].map((url, id) => ({id, key: `p_record${id}`, title: 'Page', url}));
  const {tabs, notes} = paneContext(panes, [
    {type: 'page', tabId: 77, id: 'outside'}, {type: 'worker', tabId: 5, id: 'worker'}, {type: 'page', tabId: 4, id: 'inside'},
  ], root);
  assert.deepEqual(notes, [id]);
  assert.deepEqual(tabs, [
    {type: 'tab', name: 'Page', url, id: 'desk-tab:p_record4', targetId: 'inside'},
    {type: 'tab', name: 'Page', url, id: 'desk-tab:p_record5', unreachable: true},
  ]);
  assert.equal(deskPrompt('chat'), '');
  assert.match(deskPrompt('gather'), /cite the sources/);
});

test('agent additions produce a valid rich document and replace only a unique current span', () => {
  const source = '## Research\n- **One****Two**\n- *Beta*\n1. [Reference](https://example.com/)\n<script>Hello</script>';
  const next = editNote(emptyNote(), {action: 'append', text: source});
  assert.deepEqual(next.body.map(block => block.type), ['heading', 'bullet_list', 'ordered_list', 'paragraph']);
  const formatted = asDocument(next.body);
  assert.equal(formatted.lastChild?.textContent, '<script>Hello</script>');
  assert.equal(safeLink('javascript:alert(1)'), false);
  const replace = (find: string, revision: number) => editNote(next, {action: 'replace', find, text: 'Updated', revision});
  assert.throws(() => replace('One', 4), /changed/);
  assert.throws(() => replace('e', 0), /unique/);
  assert.throws(() => editNote(note('aaa'), {action: 'replace', revision: 3, find: 'aa', text: 'x'}), /unique/);
  const changed = replace('One', 0);
  assert.match(noteText(changed.body), /UpdatedTwo/);
  assert.equal(asDocument(changed.body).child(1).child(0).child(0).child(0).marks[0]?.type.name, 'strong');
});

test('a manual edit and an appended section survive either commit order', () => {
  const base = note('Known facts');
  const manual = note('Known facts about Aux');
  const agent = editNote(base, {action: 'append', text: '- More facts'});
  for (const [left, right] of [[manual, agent], [agent, manual]] as const) {
    const merged = mergeNote(base, left, right);
    assert.equal(merged.conflict, false);
    assert.equal(noteText(merged.note.body), 'Known facts about Aux\n- More facts');
    asDocument(merged.note.body);
  }
  const revised = mergeNote(base, manual, note('Verified facts'));
  assert.equal(noteText(revised.note.body), 'Verified facts about Aux');
});

test('even a simultaneous rewrite of the same line retains both versions in a reloadable document', () => {
  const merged = mergeNote(note('First\nOriginal\nLast'), note('First\nMine\nLast'), note('First\nTheirs\nLast'));
  assert.equal(merged.conflict, true);
  assert.equal(noteText(merged.note.body), 'First\nMine\nTheirs\nLast');
  asDocument(merged.note.body);
  const initial = mergeNote(emptyNote(), note('Owner'), note('Agent'));
  assert.equal(noteText(initial.note.body), 'Owner\nAgent');
  asDocument(initial.note.body);
});

test('a remote append leaves the cursor and explicit formatting choice in place', () => {
  const before = noteState(noteBlocks('**Strong**'));
  const typing = before.apply(before.tr.setSelection(TextSelection.atEnd(before.doc)).setStoredMarks([]));
  const incoming = asDocument(noteBlocks('**Strong**\n- Appended'));
  const update = remoteChange(typing, incoming)!;
  assert.equal(update.getMeta('addToHistory'), false);
  const updated = typing.apply(update);
  assert.equal(updated.selection.from, typing.selection.from);
  assert.deepEqual(updated.storedMarks, []);
  const edited = updated.apply(updated.tr.insertText(' and plain'));
  assert.equal(edited.doc.child(0).lastChild?.text, ' and plain');
  assert.equal(edited.doc.child(0).lastChild?.marks.length, 0);
  assert.equal(edited.doc.child(1).textContent, 'Appended');
});

test('malformed or stale handoffs cannot supply the draft or a saved document capability', () => {
  const id = '5fccbe2d-e826-4326-b19b-1a182ee3cd59';
  const draft = {id, mode: 'chat', tabs: [{id: 'desk-tab:p_record4', type: 'tab', targetId: 'p', url: 'https://example.org/', name: 'Example'}]};
  assert.deepEqual(parseDraft(id, JSON.stringify(draft)), draft);
  for (const broken of ['{', 'null', '{}', JSON.stringify({...draft, id: 'wrong'}), JSON.stringify({...draft, tabs: [null]}),
    JSON.stringify({...draft, tabs: [{...draft.tabs[0], documentCapability: 'expired'}]})]) assert.equal(parseDraft(id, broken), undefined);
});

test('HTTP user information is left out of the Desk handoff', () => {
  const url = 'https://example-user:example-pass@example.org/page';
  const {tabs} = paneContext([{id: 1, key: 'p_record1', url, title: url}], [{id: 'doc', tabId: 1, type: 'page'}], 'chrome-extension://aux/aux-desk.html#note:');
  assert.deepEqual(tabs, [{id: 'desk-tab:p_record1', type: 'tab', targetId: 'doc', url: 'https://example.org/page', name: 'https://example.org/page'}]);
});

test('closing retains notes for just the submitted turn and explicit removal detaches them', () => {
  const closed = {session: 'research', turn: 'work1', ids: ['note1']};
  assert.deepEqual(notesForRequest(closed, {session: 'research', turn: 'work1'}), ['note1']);
  assert.deepEqual(notesForRequest({session: 'research', ids: []}, {session: 'research', turn: 'work1'}), []);
  for (const other of [{}, {session: 'research'}, {session: 'other', turn: 'work1'}, {session: 'research', turn: 'work2'}]) {
    assert.throws(() => notesForRequest(closed, other), /no longer attached/);
  }
});


test('an unsent chat keeps its attachment when Chromium reassigns tab and debugger IDs on restart', () => {
  const pageId = crypto.randomUUID();
  const draft = '5904b4d9-4571-45c8-ae11-f1dd6de6a152';
  const from = (id: number, target: string, page: string = pageId) => paneContext(
    [{id, key: page, url: 'https://www.nps.gov/', title: 'National Park Service'}],
    [{tabId: id, type: 'page', id: target}], 'chrome-extension://aux/aux-desk.html#note:').tabs;
  const saved = parseDraft(draft, JSON.stringify({id: draft, mode: 'chat', tabs: from(77, 'old')}));
  const restored = from(12, 'new');
  assert.equal(saved?.tabs[0]?.id, 'desk-tab:' + pageId);
  assert.equal(restored[0]?.id, saved?.tabs[0]?.id);
  assert.equal(restored[0]?.targetId, 'new');
  assert.notEqual(from(77, 'other', 'p_unrelated')[0]?.id, saved?.tabs[0]?.id);
});
