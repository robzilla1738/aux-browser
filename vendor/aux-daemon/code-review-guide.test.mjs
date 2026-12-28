import assert from 'node:assert/strict';
import test from 'node:test';
import {normalizeReviewGuide, reviewGuideInput, reviewGuideRequest} from './namespaces/code-review-guide.mjs';
import {createReviews, reviewHunks} from './namespaces/code-review.mjs';

const SHA = 'b'.repeat(40), BASE = 'c'.repeat(40);
const a = {path: 'src/checkout.ts', status: 'modified', hunks: reviewHunks('@@ -11,2 +11,2 @@\n-const before = old;\n+const next = fixed;\n same\n')};
const b = {path: 'generated/lock.json', status: 'modified', hunks: []};
const guide = JSON.stringify({stops: [{title: 'Checkout logic', reason: 'Read the implementation first.', question: 'How do discounts round?',
  files: [{path: a.path, side: 'RIGHT', line: 12, startLine: 11, excerpt: 'invented'}, {path: 'foreign.ts', side: 'LEFT', line: 1}, {path: a.path}]}]});
test('a review guide validates GitHub coordinates, builds real excerpts and includes every unassigned file', () => {
  const normalized = normalizeReviewGuide(guide, [a, b]);
  assert.deepEqual(normalized[0].files, [{path: a.path, anchor: {side: 'RIGHT', startLine: 11, line: 12, excerpt: '+const next = fixed;\n same'}}]);
  assert.deepEqual(normalized[1], {files: [{path: b.path}]});
  assert.equal(normalizeReviewGuide(JSON.stringify({stops: [{title: 'Look here', files: [{path: a.path, side: 'RIGHT', line: 40}]}]}), [a])[0].files[0].anchor, undefined);
  assert.throws(() => normalizeReviewGuide('try something else', [a]), /valid sections/);
  const many = Array.from({length: 5000}, (_, index) => ({...a, path: `file-${index}.ts`}));
  assert.ok(Buffer.byteLength(JSON.stringify(reviewGuideInput(many, 72 * 1024))) <= 72 * 1024, 'the files that fit the room');
  const long = {...a, hunks: reviewHunks(`@@ -1,0 +1,40 @@\n${Array.from({length: 40}, (_, index) => `+line ${index}`).join('\n')}\n`)};
  assert.equal(reviewGuideInput([long, a], 1 << 20)[0].changes.length, 40, 'every changed line when the diff fits');
  const fitted = reviewGuideInput([long, a], 1200);
  assert.ok(fitted.length === 2 && fitted[0].changes.length < 40 && Buffer.byteLength(JSON.stringify(fitted)) <= 1200, 'every file, each with the lines that fit');
});

test('review guide accounts for the title and includes changes even when all file names cannot fit', () => {
  const title = '移行';
  const files = [b, a, {...a, path: 'lib/other.ts'}];
  const payload = reviewGuideRequest(files, title, 180);
  assert.ok(Buffer.byteLength(payload.json) <= 180);
  assert.deepEqual(payload.coverage, {files: 1, totalFiles: 3, lines: 1, totalLines: 4});
  assert.equal(JSON.parse(payload.json).files[0].path, a.path);
  assert.equal(reviewGuideRequest(files, title, 110), undefined, 'a path alone cannot replace the available diff');
  assert.equal(reviewGuideRequest(files, title, 0), undefined);
  assert.equal(reviewGuideRequest(files, title, 5000).coverage, undefined);
  assert.equal(JSON.parse(reviewGuideRequest([b], title, 500).json).files[0].path, b.path, 'a binary-only PR still has useful metadata');
});

test('a long first line does not hide a later change that fits, and an omitted patch still counts', () => {
  const file = {...a, hunks: reviewHunks('@@ -0,0 +1,2 @@\n+' + '海'.repeat(230) + '\n+fix()')};
  const result = reviewGuideRequest([file], 'Migration', 384);
  assert.ok(Buffer.byteLength(result.json) <= 384);
  assert.deepEqual(JSON.parse(result.json).files[0].changes, [{side: 'RIGHT', line: 2, text: '+fix()'}]);
  assert.deepEqual(result.coverage, {files: 1, totalFiles: 1, lines: 1, totalLines: 2});
  const missing = reviewGuideRequest([{...b, changedLines: 1430}], 'Migration', 4096);
  assert.deepEqual(missing.coverage, {files: 1, totalFiles: 1, lines: 0, totalLines: 1430});
});

test('guide generation is pinned to the selected model and hides quotations after the head changes', async () => {
  const saved = new Map(), used = [];
  let head = SHA, room = 1;
  const owner = {number: 1, url: 'https://github.com/owner/repo/pull/1'};
  const context = {login: 'morgan', env: {}};
  const reviews = createReviews({github: {}, refuse: (code, text) => Object.assign(Error(text), {code}), store: {
    read: key => saved.get(key), write: (key, value) => saved.set(key, value),
  }, readPr: async () => owner, key: (accountId, id) => `${accountId}:${id}`, notify() {}, contextFor: async () => context,
    generateGuide: async input => (used.push(input.data(room)), guide),
    run: async (_name, args) => ({code: 0, stdout: JSON.stringify(args.includes('--paginate') ?
      [[{filename: a.path, patch: '@@ -11,2 +11,2 @@\n-const before = old;\n+const next = fixed;\n same\n', status: 'modified'}]] :
      {number: 1, node_id: 'PR1', changed_files: 3, additions: 9, deletions: 2, state: 'open', html_url: owner.url, base: {sha: BASE, repo: {full_name: 'owner/repo'}}, head: {sha: head}})})});
  const model = {provider: 'muse-cli', modelId: 'ember'}, input = {number: 1, head: SHA, base: BASE, generate: true};
  const scoped = {accountId: 3, chat: {id: 'review-chat', model}, root: '/work', context, input, isUser: true};
  await assert.rejects(reviews.guide(scoped), {code: 'PRECONDITION_FAILED'});
  assert.equal(used.length, 0);
  room = 72 * 1024;
  const result = await reviews.guide(scoped);
  assert.deepEqual(result.guide.model, model);
  assert.deepEqual(result.guide.coverage, {files: 1, totalFiles: 3, lines: 2, totalLines: 11});
  assert.match(used[0], /const next = fixed/);
  assert.deepEqual(await reviews.guide({...scoped, input: {number: 1}}), result);
  head = 'd'.repeat(40);
  assert.deepEqual(await reviews.guide({...scoped, input: {number: 1}}), {guide: null, stale: true});
  await assert.rejects(reviews.guide(scoped), {code: 'CONFLICT'});
  assert.equal(used.length, 1);
});
