import assert from 'node:assert/strict';
import {test} from 'node:test';
import {classify, emptyState, MAX_ENTRIES, parseState, preview, prune, recordCapture, searchEntries} from './clipboard-history.ts';

const DAY = 86_400_000;

test('a copy is kept once: copying it again moves it to the top and counts it', () => {
  let state = emptyState();
  state = recordCapture(state, {text: 'hello', app: 'com.apple.TextEdit', appName: 'TextEdit'}, 1000).state;
  state = recordCapture(state, {text: 'https://aux.dev/docs'}, 2000).state;
  const again = recordCapture(state, {text: 'hello'}, 3000);
  assert.deepEqual(again.state.entries.map(entry => entry.text), ['hello', 'https://aux.dev/docs']);
  assert.equal(again.kept?.copies, 2);
  assert.equal(again.kept?.firstAt, 1000);
  assert.equal(again.state.entries[1]?.kind, 'link');
});

test('concealed copies, ignored apps, empty copies and a switched-off history are not kept', () => {
  const state = emptyState();
  assert.equal(recordCapture(state, {text: 'hunter2', concealed: true}, 1).skipped, 'concealed');
  assert.equal(recordCapture(state, {text: 'hunter2', app: 'com.1password.1password'}, 1).skipped, 'ignored-app');
  assert.equal(recordCapture(state, {text: '   '}, 1).skipped, 'empty');
  assert.equal(recordCapture({...state, config: {...state.config, enabled: false}}, {text: 'x'}, 1).skipped, 'disabled');
});

test('files and images are entries of their own kind', () => {
  const state = emptyState();
  const files = recordCapture(state, {files: ['/Users/r/a.pdf', '/Users/r/b.png']}, 1).kept!;
  assert.equal(files.kind, 'files');
  assert.equal(files.text, '/Users/r/a.pdf\n/Users/r/b.png');
  const image = recordCapture(state, {image: '/tmp/1.png', width: 1280, height: 720}, 1, 'hash').kept!;
  assert.equal(image.kind, 'image');
  assert.equal(image.text, '1280 × 720');
});

test('old copies past the retention and copies past the cap go; pinned ones stay', () => {
  let state = emptyState();
  state = recordCapture(state, {text: 'old pinned'}, 0).state;
  state = {...state, entries: state.entries.map(entry => ({...entry, pinned: true}))};
  state = recordCapture(state, {text: 'old'}, 0).state;
  const {state: kept, dropped} = prune(state, 31 * DAY);
  assert.deepEqual(kept.entries.map(entry => entry.text), ['old pinned']);
  assert.deepEqual(dropped.map(entry => entry.text), ['old']);
  let many = emptyState();
  for (let i = 0; i <= MAX_ENTRIES; i++) many = recordCapture(many, {text: 'copy ' + i}, i).state;
  assert.equal(many.entries.length, MAX_ENTRIES);
  assert.equal(many.entries.at(-1)?.text, 'copy 1');
});

test('search matches every word in the text or the app, pinned first', () => {
  let state = emptyState();
  state = recordCapture(state, {text: 'quarterly report draft', appName: 'Pages'}, 1).state;
  state = recordCapture(state, {text: 'report link', appName: 'Aux'}, 2).state;
  state = {...state, entries: state.entries.map(entry => entry.text.startsWith('quarterly') ? {...entry, pinned: true} : entry)};
  assert.deepEqual(searchEntries(state, 'report').map(entry => entry.text), ['quarterly report draft', 'report link']);
  assert.deepEqual(searchEntries(state, 'report aux').map(entry => entry.text), ['report link']);
  assert.deepEqual(searchEntries(state, 'pages draft').map(entry => entry.text), ['quarterly report draft']);
});

test('a damaged file reads back as an empty history with the defaults', () => {
  const state = parseState({config: {enabled: 'yes', retentionDays: -1}, entries: [{id: 1}, {id: 'a', text: 'kept', at: 5}]});
  assert.equal(state.config.enabled, true);
  assert.equal(state.config.retentionDays, 30);
  assert.deepEqual(state.entries.map(entry => entry.text), ['kept']);
  assert.ok(state.config.ignoredApps.includes('com.1password.1password'));
});

test('what a copy is, and what the list shows of it', () => {
  assert.equal(classify('#ff8800'), 'color');
  assert.equal(classify('rgb(255, 136, 0)'), 'color');
  assert.equal(classify('https://example.com/a?b=c'), 'link');
  assert.equal(classify('mailto:a@b.co'), 'link');
  assert.equal(classify('see https://example.com'), 'text');
  assert.equal(classify('not a url'), 'text');
  const shown = preview({id: 'x', kind: 'text', text: 'one\ntwo\nthree', at: 1, firstAt: 1, copies: 1});
  assert.equal(shown.preview, 'one two three');
  assert.equal(shown.lines, 3);
});

test('the same picture copied twice is one entry: the second file is dropped and the first kept', () => {
  const first = recordCapture(emptyState(), {image: '/tmp/a.png', width: 4, height: 3}, 1000, 'hash-1');
  const second = recordCapture(first.state, {image: '/tmp/b.png', width: 4, height: 3}, 2000, 'hash-1');
  assert.deepEqual([second.state.entries.length, second.kept?.image, second.kept?.copies, second.dropped.map(entry => entry.image)], [1, '/tmp/a.png', 2, ['/tmp/b.png']]);
});
