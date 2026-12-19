import assert from 'node:assert/strict';
import test from 'node:test';
import {normalizeReviewGuide, reviewGuideInput} from './namespaces/code-review-guide.mjs';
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

test('guide generation is pinned to the selected model and hides quotations after the head changes', async () => {
  const saved = new Map(), used = [];
  let head = SHA;
  const owner = {number: 1, url: 'https://github.com/owner/repo/pull/1'};
  const context = {login: 'morgan', env: {}};
  const reviews = createReviews({github: {}, refuse: (code, text) => Object.assign(Error(text), {code}), store: {
    read: key => saved.get(key), write: (key, value) => saved.set(key, value),
  }, readPr: async () => owner, key: (accountId, id) => `${accountId}:${id}`, notify() {}, contextFor: async () => context,
    generateGuide: async input => (used.push(input), guide),
    run: async (_name, args) => ({code: 0, stdout: JSON.stringify(args.includes('--paginate') ?
      [[{filename: a.path, patch: '@@ -11,2 +11,2 @@\n-const before = old;\n+const next = fixed;\n same\n', status: 'modified'}]] :
      {number: 1, node_id: 'PR1', state: 'open', html_url: owner.url, base: {sha: BASE, repo: {full_name: 'owner/repo'}}, head: {sha: head}})})});
  const model = {provider: 'muse-cli', modelId: 'ember'}, input = {number: 1, head: SHA, base: BASE, generate: true};
  const scoped = {accountId: 3, chat: {id: 'review-chat', model}, root: '/work', context, input, isUser: true};
  const result = await reviews.guide(scoped);
  assert.deepEqual(result.guide.model, model);
  assert.match(used[0].data(72 * 1024), /const next = fixed/);
  assert.deepEqual(await reviews.guide({...scoped, input: {number: 1}}), result);
  head = 'd'.repeat(40);
  assert.deepEqual(await reviews.guide({...scoped, input: {number: 1}}), {guide: null, stale: true});
  await assert.rejects(reviews.guide(scoped), {code: 'CONFLICT'});
  assert.equal(used.length, 1);
});
