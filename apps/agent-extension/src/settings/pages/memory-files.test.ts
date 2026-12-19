// Memory → Overview and History: the acceptance list of settings-memory.md that needs no screen.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {byDay, canRevert, conversation, countsOf, details, diffLines, entryNote, entryTitle, firstFile, historyDay, isLarge, memoryLabel, mergedSave, sizeLabel, totalsOf, tree, triggerLabel, viewOf, type HistoryEntry, type MemoryFile} from './memory-files.ts';

const file = (path: string, sizeBytes = 100): MemoryFile => ({path, absolutePath: `/m/${path}`, sizeBytes, lastUpdatedAt: null});

test('the files as a tree in display order: folders first, the main folders and the root pages ranked, episodic pages newest first; a file over 256 KB waits', () => {
  const names = (nodes: ReturnType<typeof tree>): unknown[] => nodes.map(node => (node.children.length ? [node.name, names(node.children)] : node.name));
  assert.deepEqual(names(tree([file('user.md'), file('people/jane.md'), file('daily/2026-11-12.md'), file('people/amir.md'), file('MEMORY.md')])), [['people', ['amir.md', 'jane.md']], ['daily', ['2026-11-12.md']], 'user.md', 'MEMORY.md']);
  assert.deepEqual(names(tree([file('episodic/2026-11-10.md'), file('episodic/2026-11-12.md'), file('.hidden/x.md'), file('USER.md'), file('TAXONOMY.md')])), [['episodic', ['2026-11-12.md', '2026-11-10.md']], 'USER.md', 'TAXONOMY.md']);
  assert.deepEqual([isLarge(file('a', 256 * 1024)), isLarge(file('a', 256 * 1024 + 1)), sizeLabel(300 * 1024), sizeLabel(3 * 1024 * 1024)], [false, true, '300 KB', '3.0 MB']);
});

const ORIGINAL = ['# Jane', '<!-- id: 7 -->', '* Works at Initech', '* Likes tea   ', '', '<!--', 'kept by the agent', '-->', 'Moved in 2024. <!-- source: chat -->', ''].join('\n');

test('the editor’s view leaves out HTML comments, whole lines and parts of lines', () => {
  assert.equal(viewOf(ORIGINAL), ['# Jane', '* Works at Initech', '* Likes tea   ', '', 'Moved in 2024.'].join('\n'));
});

test('a save puts only the changed lines into the file as it was', () => {
  // Nothing changed, though the view restyled the bullets and dropped the spaces: the file is byte for byte the same.
  assert.equal(mergedSave(ORIGINAL, ['# Jane', '- Works at Initech', '- Likes tea', '', 'Moved in 2024.'].join('\n')), ORIGINAL);
  // An edited line replaces only itself; the hidden comment beside it and the restyled bullet stay.
  assert.equal(mergedSave(ORIGINAL, ['# Jane', '- Works at Globex', '- Likes tea', '', 'Moved in 2024.'].join('\n')), ORIGINAL.replace('* Works at Initech', '- Works at Globex'));
  // A new line beside hidden lines goes before them; a removed line takes only itself.
  assert.equal(mergedSave(ORIGINAL, ['# Jane', '- Works at Initech', '', 'Has a dog.', 'Moved in 2024.'].join('\n')), ['# Jane', '<!-- id: 7 -->', '* Works at Initech', '', 'Has a dog.', '<!--', 'kept by the agent', '-->', 'Moved in 2024. <!-- source: chat -->', ''].join('\n'));
  // The trailing newline is kept as it was, either way.
  assert.equal(mergedSave('one\ntwo', 'one\ntwo\nthree\n'), 'one\ntwo\nthree');
  assert.equal(mergedSave('one\n<!-- x -->\n', ''), '<!-- x -->\n');
});

const entry = (more: Partial<HistoryEntry> = {}): HistoryEntry => ({id: 'h1', trigger: 'nightly', status: 'success', startedAt: '2026-11-12T03:00:00Z', changes: [], ...more});

test('history: the trigger’s words, the details table, and what can be reverted', () => {
  assert.deepEqual([triggerLabel('session_completed'), triggerLabel('nightly'), triggerLabel('settings_ui'), triggerLabel('something_new'), triggerLabel(undefined)], ['Session completed', 'Overnight curation', 'Settings edit', 'something_new', '-']);
  assert.deepEqual(details(entry({elapsedMs: 83_400, model: {provider: 'aux', modelId: 'm-1'}, usage: {input: 1200, output: 300, cacheRead: 5000, cacheWrite: 100, totalTokens: 6600, costUsd: 0.01234}})), [['Trigger', 'Overnight curation'], ['Duration', '83.4s'], ['Model', 'aux / m-1'], ['Tokens', '6600 (1200 in · 300 out)'], ['Cache', '76% (5000 read · 100 write)'], ['Cost', '$0.0123']]);
  assert.deepEqual(details(entry()).slice(1).map(([, value]) => value), ['-', '-', '-', '-', '-']);
  const changed = entry({changes: [{path: 'user.md', beforeContent: 'a\nb\n', afterContent: 'a\nc\nd\n'}, {path: 'new.md', addedLines: 4, removedLines: 0}]});
  assert.deepEqual([countsOf(changed.changes[0]!), totalsOf(changed), diffLines(changed.changes[0]!)], [{added: 2, removed: 1}, {added: 6, removed: 1}, [{mark: ' ', text: 'a'}, {mark: '-', text: 'b'}, {mark: '+', text: 'c'}, {mark: '+', text: 'd'}]]);
  assert.deepEqual([canRevert(changed), canRevert(entry()), canRevert({...changed, status: 'failed'})], [true, false, false]);
  assert.deepEqual([entryTitle(entry({sessionTitle: 'Trip plan'})), entryTitle(entry()), entryNote(entry({status: 'failed', result: {errorMessage: 'No model.'}})), entryNote(entry({status: 'skipped', result: {skippedReason: 'no new messages'}})), entryNote(entry())], ['Trip plan', 'Overnight curation', 'No model.', 'no new messages', undefined]);
});

test('history is grouped by day, and a run’s conversation leaves out a bare DONE or NONE', () => {
  const days = byDay([entry({id: 'a', startedAt: '2026-11-12T09:00:00Z'}), entry({id: 'b', startedAt: '2026-11-12T03:00:00Z'}), entry({id: 'c', startedAt: '2026-11-11T03:00:00Z'})], entry => entry.startedAt.slice(0, 10));
  assert.deepEqual(days.map(day => [day.day, day.entries.map(each => each.id)]), [['2026-11-12', ['a', 'b']], ['2026-11-11', ['c']]]);
  assert.deepEqual(conversation({messages: [{role: 'user', content: 'What changed?'}, {role: 'assistant', content: [{type: 'text', text: 'Saved: Jane moved.'}]}, {role: 'assistant', content: ' NONE '}, {role: 'assistant', content: 'DONE'}, {role: 'user', content: 'DONE'}]}), [{role: 'user', text: 'What changed?'}, {role: 'assistant', text: 'Saved: Jane moved.'}, {role: 'user', text: 'DONE'}]);
});

test('memory and history show readable file names and dates', () => {
  const change = {path: 'USER.md', addedLines: 2, removedLines: 1};
  assert.deepEqual(
    [entry({type: 'dreaming'}), entry({type: 'dreaming', status: 'skipped'}), entry({type: 'edit', changes: [change]}), entry({type: 'extraction', sessionId: 's1'}), entry({type: 'extraction', sessionTitle: 'Trip'}), entry({type: 'revert'})].map(entryTitle),
    ['Memory review', 'Memory review', 'Edited About you', 'Extracted from session', 'Trip', 'Reverted memory'],
  );
  assert.deepEqual(['episodic', 'episodic/2026-11-18.md', 'MEMORY.md', 'people/alex.md'].map(path => memoryLabel(path, 'en-US')), ['Daily notes', 'Nov 18, 2026', 'Long-term memory', 'Alex']);
  const now = new Date(2026, 10, 13, 12).getTime();
  assert.deepEqual([historyDay({startedAt: new Date(2026, 10, 13, 1).toISOString()}, now, 'en-US'), historyDay({startedAt: '', finishedAt: new Date(2026, 10, 12, 9).toISOString()}, now, 'en-US'), historyDay({startedAt: new Date(2026, 10, 10, 9).toISOString()}, now, 'en-US'), historyDay({startedAt: 'never'}, now)], ['Today', 'Yesterday', 'November 10, 2026', 'Unknown']);
  assert.equal(firstFile(tree([file('MEMORY.md'), file('episodic/2026-11-10.md'), file('episodic/2026-11-12.md')]))?.path, 'episodic/2026-11-12.md');
});

test('daily log disclosures preserve paragraphs and only group dates in the file list', async () => {
  const {dailyEntries, calendarTree, tree} = await import('./memory-files.ts');
  const files = Array.from({length: 9}, (_, i) => ({path: 'episodic/2026-12-0' + (i + 1) + '.md', absolutePath: '', sizeBytes: 10, lastUpdatedAt: null}));
  const month = calendarTree(tree(files))[0]!.children[0]!;
  assert.deepEqual(month.children.map(node => node.path), files.map(file => file.path).reverse());
  const content = '# 2026-12-01\n\n## 08:30 — Project notes\nOne\n\nTwo\n## 13:00 — Call\nThree';
  assert.deepEqual(dailyEntries(files[0]!.path, content), [{time: '08:30', title: 'Project notes', body: 'One\n\nTwo'}, {time: '13:00', title: 'Call', body: 'Three'}]);
  assert.equal(dailyEntries(files[0]!.path, content + '\n~~~'), undefined);
  assert.equal(dailyEntries('USER.md', content), undefined);
});
