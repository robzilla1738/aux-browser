import assert from 'node:assert/strict';
import {test} from 'node:test';
import {comparePages, decode, encode, printPage, type PageBlock} from './since-visit-diff.ts';

const p = (text: string, kind: PageBlock['kind'] = 'text'): PageBlock => ({kind, text});
/** Compares a stored (encoded and decoded) reading of `before` with `after` as read live. */
function diff(before: PageBlock[], after: PageBlock[]) {
  return comparePages(decode(encode(printPage(before)))!, printPage(after, true));
}
const words = (block: PageBlock, ranges: Array<[number, number]>) => ranges.map(([start, end]) => block.text.slice(start, end));

const ARTICLE = [
  p('Release notes', 'heading'),
  p('The new build makes scrolling smoother on long pages.'),
  p('Tabs now remember their zoom level between visits.'),
  p('Downloads show their progress in the address field.'),
  p('Fixed a crash when closing a window with a pinned tab.', 'item'),
  p('Fixed a hang when importing bookmarks from Safari.', 'item'),
];

test('the same page is no change', () => {
  assert.deepEqual(diff(ARTICLE, ARTICLE), {changes: [], groups: 0, removed: 0, replaced: false});
});

test('times, dates, ages, counters and ids are noise', () => {
  const before = [
    p('Posted 3 hours ago by maria'),
    p('Updated 9:41 AM, Dec 3, 2026'),
    p('1,204 views · 88 comments'),
    p('Build a3f9c2e1 deployed on 2026-12-03T09:00:00Z'),
    p('Session 0b9f1f0e-58d2-4c35-a8a4-0e9b3c4d2f10 started yesterday'),
    p('42'),
    p('Comments (12)'),
    p('Last seen 5m'),
    ...ARTICLE,
  ];
  const after = [
    p('Posted 5 hours ago by maria'),
    p('Updated 2:15 PM, Dec 4, 2026'),
    p('1.3k views · 91 comments'),
    p('Build 77be01d4 deployed on 2026-12-04T14:12:09Z'),
    p('Session 4d6e2a1b-0c3f-4e8a-9b7d-1f2e3d4c5b6a started today'),
    p('57'),
    p('Comments (19)'),
    p('Last seen 2h'),
    ...ARTICLE,
  ];
  assert.deepEqual(diff(before, after).changes, []);
});

test('the page marking a time (<time>) masks it whatever its words', () => {
  const before = [{kind: 'text' as const, text: 'Shipped Thursday afternoon', times: [[8, 26]] as Array<[number, number]>}, ...ARTICLE];
  const after = [{kind: 'text' as const, text: 'Shipped a little while back', times: [[8, 27]] as Array<[number, number]>}, ...ARTICLE];
  assert.deepEqual(diff(before, after).changes, []);
});

test('prices and real figures in prose still count', () => {
  const before = [p('$45'), p('The plan includes 20 seats and 5 projects for every team.'), ...ARTICLE];
  const after = [p('$49'), p('The plan includes 25 seats and 5 projects for every team.'), ...ARTICLE];
  const result = diff(before, after);
  assert.deepEqual(result.changes.map(change => [change.index, change.kind]), [[0, 'edited'], [1, 'edited']]);
  assert.deepEqual(words(after[1]!, result.changes[1]!.ranges), ['25']);
});

test('moved blocks are not a change', () => {
  const moved = [ARTICLE[0]!, ARTICLE[3]!, ARTICLE[1]!, ARTICLE[5]!, ARTICLE[2]!, ARTICLE[4]!];
  assert.deepEqual(diff(ARTICLE, moved), {changes: [], groups: 0, removed: 0, replaced: false});
});

test('an edited paragraph is edited, with only its new words marked', () => {
  const after = [...ARTICLE];
  after[2] = p('Tabs now remember their zoom level and scroll position between visits.');
  const result = diff(ARTICLE, after);
  assert.equal(result.changes.length, 1);
  assert.deepEqual([result.changes[0]!.index, result.changes[0]!.kind], [2, 'edited']);
  assert.deepEqual(words(after[2]!, result.changes[0]!.ranges), ['and scroll position']);
});

test('an edit that only removes words still shows the block, with nothing to mark', () => {
  const after = [...ARTICLE];
  after[1] = p('The new build makes scrolling smoother.');
  const result = diff(ARTICLE, after);
  assert.deepEqual(result.changes, [{index: 1, kind: 'edited', ranges: [], group: 0}]);
});

test('new blocks are added; neighbours form one stop, apart ones two', () => {
  const after = [ARTICLE[0]!, p('A brand new section about split view.', 'heading'), p('Split view puts two pages side by side.'), ...ARTICLE.slice(1, 5), p('Fixed sync stalling after waking the Mac.', 'item'), ARTICLE[5]!];
  const result = diff(ARTICLE, after);
  assert.deepEqual(result.changes.map(change => [change.index, change.kind, change.group]), [[1, 'added', 0], [2, 'added', 0], [7, 'added', 1]]);
  assert.equal(result.groups, 2);
});

test('an edit and a move together: the moved block is quiet, the edit is found', () => {
  const after = [ARTICLE[0]!, ARTICLE[5]!, ARTICLE[1]!, p('Tabs now remember their zoom level between all visits.'), ARTICLE[3]!, ARTICLE[4]!];
  const result = diff(ARTICLE, after);
  assert.deepEqual(result.changes.map(change => [change.index, change.kind]), [[3, 'edited']]);
  assert.deepEqual(words(after[3]!, result.changes[0]!.ranges), ['all']);
});

test('removed blocks are counted, never shown', () => {
  const result = diff(ARTICLE, ARTICLE.filter((_, index) => index !== 3));
  assert.deepEqual([result.changes, result.removed], [[], 1]);
});

test('a page that is now a different page is replaced, not a wall of changes', () => {
  const other = Array.from({length: 10}, (_, index) => p(`Completely different story number ${'abcdefghij'[index]} about gardening`));
  const result = diff([...ARTICLE, ...Array.from({length: 4}, (_, index) => p(`Older note ${'wxyz'[index]} on browsers`))], other);
  assert.deepEqual([result.replaced, result.changes.length], [true, 0]);
});

test('a snapshot keeps no text and survives storage; a foreign one reads as none', () => {
  const data = encode(printPage(ARTICLE));
  assert.ok(!new TextDecoder().decode(data.buffer).includes('zoom'));
  assert.deepEqual(decode(data)!.map(print => [...print.hashes]), printPage(ARTICLE).map(print => [...print.hashes]));
  assert.equal(decode(Uint32Array.of(99, 0)), null);
  assert.equal(decode(data.subarray(0, data.length - 1)), null);
});

test('case, width and spacing do not count as edits', () => {
  const after = ARTICLE.map(block => ({...block, text: block.text.toUpperCase().replaceAll(' ', '  ')}));
  assert.deepEqual(diff(ARTICLE, after).changes, []);
});

test('a long page diffs quickly', () => {
  const big = Array.from({length: 5000}, (_, index) => p(`Paragraph ${index.toString(36)}x talks about item ${(index * 7919).toString(36)}q and more words here`));
  const changed = big.map((block, index) => (index % 500 === 0 ? p(`${block.text} plus an extra clause`) : block));
  const started = performance.now();
  const result = diff(big, changed);
  assert.equal(result.changes.length, 10);
  assert.ok(performance.now() - started < 2000);
});

test('a long page of everyday words diffs in time that grows with the page, not its square', () => {
  const common = 'the of and to a in is that it was for on are as with they at be this from have or by not but what all were when we there can an your which their said if do will each about how up out them then she many some so these would other into has more her two like him see time could no make than first been its who now people my made over did down only way find use may long little very after just where most know'.split(' ');
  // Every block mostly common words, a few of its own; half of them edited, none moved.
  const sentence = (index: number) => Array.from({length: 24}, (_, at) => (at % 4 === 0 ? `w${index.toString(36)}z${at}q` : common[(index * 31 + at * 17) % common.length])).join(' ');
  const page = Array.from({length: 8000}, (_, index) => p(sentence(index)));
  const later = page.map((block, index) => (index % 2 === 0 ? p(`${block.text} plus${index}x clause`) : block));
  const before = decode(encode(printPage(page)))!;
  const after = printPage(later, true);
  const started = performance.now();
  const result = comparePages(before, after);
  // Before stop-words were left out of the lookup, this compared every block with every other (seconds, not tens of ms).
  assert.ok(performance.now() - started < 1500);
  assert.equal(result.changes.length, 4000);
  assert.ok(result.changes.every((change, at) => change.kind === 'edited' && change.index === at * 2 && words(later[change.index]!, change.ranges).join(' ') === `plus${change.index}x clause`));
});

test('blocks sharing only the page\'s stop-words are not edits of each other', () => {
  const filler = 'the and of to in it is was for on';
  // Forty blocks share the same ten common words; two side by side are replaced by two that share only those.
  const page = Array.from({length: 40}, (_, index) => p(`${filler} ${index.toString(36)}u`));
  const later = page.map((block, index) => (index === 5 ? p(`${filler} something new`) : index === 6 ? p(`${filler} another thing`) : block));
  assert.deepEqual(diff(page, later).changes.map(change => [change.index, change.kind]), [[5, 'added'], [6, 'added']]);
});
