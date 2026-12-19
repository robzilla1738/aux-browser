import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {createReviews, reviewHunks} from './namespaces/code-review.mjs';

const patch = ['@@ -10,4 +20,4 @@ function checkout()', ' context', '-old name', '-old total', '+new name', '+new total', ' final',
  '@@ -100 +140 @@', '-same name', '+different name'].join('\n');
const head = 'a'.repeat(40), base = 'b'.repeat(40);
const url = 'https://github.com/team/shop/pull/17';
const chat = {id: 'chat-1'}, context = {login: 'reviewer', env: {}};
const file = 'src/checkout.ts';
const args = input => ({accountId: 7, chat, root: '/local/shop', context, input: {number: 17, ...input}});
const notes = [{path: file, side: 'LEFT', startLine: 11, line: 12, body: 'Keep these protections.'},
  {path: file, side: 'RIGHT', line: 22, body: 'Can this be covered by a test?'}];

test('GitHub ranges use both hunk offsets and do not give an added line a left anchor', () => {
  const [first, second] = reviewHunks(patch);
  assert.deepEqual(first.lines.map(({left, right}) => [left, right]), [[10, 20], [11, undefined], [12, undefined], [undefined, 21], [undefined, 22], [13, 23]]);
  assert.deepEqual(second.lines.map(({left, right}) => [left, right]), [[100, undefined], [undefined, 140]]);
});

test('one review stays private until approved and resumes the same GitHub pending review after lost replies', async () => {
  const saved = new Map(), mutations = [];
  let remote, group = [], currentHead = head, loseCreate = true, loseSubmit = true;
  const refuse = (code, message) => Object.assign(Error(message), {code});
  const ok = reply => ({code: 0, stdout: JSON.stringify(reply)});
  const run = async (_program, call) => {
    const endpoint = call[3];
    if (endpoint === 'repos/team/shop/pulls/17') return ok({number: 17, node_id: 'P_17', html_url: url, state: 'open',
      head: {sha: currentHead}, base: {sha: base, repo: {full_name: 'team/shop'}}, user: {login: 'author'}});
    if (endpoint === 'repos/team/shop/pulls/17/files?per_page=100') return ok([[{filename: file, patch, status: 'modified'}]]);
    if (endpoint === 'repos/team/shop/pulls/17/reviews?per_page=100') return ok([remote ? [remote] : []]);
    if (endpoint === 'repos/team/shop/pulls/17/reviews/19/comments?per_page=100') return ok([group]);
    assert.equal(endpoint, 'graphql');
    const {query, variables: {input}} = JSON.parse(await readFile(call.at(-1), 'utf8'));
    mutations.push({query, input});
    if (query.includes('addPullRequestReview')) {
      const {commitOID, body, threads} = input;
      remote = {id: 19, node_id: 'R_19', user: {login: 'reviewer'}, body, state: 'PENDING', commit_id: commitOID, html_url: url + '#pullrequestreview-19'};
      group = threads.map(note => ({...note, start_line: note.startLine}));
      if (loseCreate) {
        loseCreate = false;
        return {code: 1, stderr: 'Disconnected after creating the review'};
      }
      return ok({data: {addPullRequestReview: {pullRequestReview: {id: 'R_19', state: 'PENDING'}}}});
    }
    assert.equal(input.pullRequestReviewId, 'R_19');
    assert.equal(input.event, 'REQUEST_CHANGES');
    assert.equal(input.body, 'Please revise the total.');
    remote = {...remote, body: input.body, state: 'CHANGES_REQUESTED'};
    if (loseSubmit) {
      loseSubmit = false;
      return {code: 1, stderr: 'Disconnected after submitting the review'};
    }
    return ok({data: {submitPullRequestReview: {pullRequestReview: {id: 'R_19', state: 'CHANGES_REQUESTED', url: remote.html_url}}}});
  };
  const create = () => createReviews({run, github: {}, refuse, key: (u, id) => `${u}:${id}`, notify() {},
    store: {read: key => saved.get(key), write: (key, value) => value ? saved.set(key, structuredClone(value)) : saved.delete(key)},
    readPr: async () => ({number: 17, url}), contextFor: async () => context});
  let review = create();
  assert.match((await review.reviewDiff(args({path: file}))).text, /11\t\t-old name/);
  await assert.rejects(review.draftReview(args({head, base, verdict: 'comment', notes: [{...notes[0], line: 100}]})), /visible range/);
  await assert.rejects(review.draftReview(args({head, base, verdict: 'comment', notes: [{...notes[1], side: 'LEFT'}]})), /visible range/);
  const draft = (await review.draftReview(args({head, base, verdict: 'requestChanges', body: 'Please revise the total.', notes}))).details;
  assert.equal(mutations.length, 0);
  const reject = async () => { throw Error('User denied'); };
  const approve = async title => {
    assert.match(title, /github.com\/team\/shop#17 as @reviewer/);
    assert.match(title, /LEFT · 11–12\nKeep these protections\./);
    assert.match(title, /RIGHT · 22\nCan this be covered by a test\?/);
  };
  const draftInput = args({draftId: draft.id});
  await assert.rejects(review.submitReview({...draftInput, ask: reject}), /User denied/);
  await assert.rejects(review.submitReview({...draftInput, ask: async () => { currentHead = 'c'.repeat(40); }}), /revision or GitHub account changed/);
  assert.equal(mutations.length, 0, 'a changed head after approval produces no mutation');
  currentHead = head;
  await assert.rejects(review.submitReview({...draftInput, ask: approve}), /Disconnected after creating/);
  assert.deepEqual(mutations[0].input.threads, [{...notes[0], startSide: 'LEFT'}, notes[1]]);
  assert.equal(mutations[0].input.commitOID, head);
  assert.equal(mutations[0].input.event, undefined, 'stage a pending review after approval');

  review = create();
  group[0].body = 'Edited elsewhere';
  await assert.rejects(review.submitReview({...draftInput, ask: approve}), /changed on GitHub/);
  assert.equal(mutations.length, 1);
  group[0].body = notes[0].body;
  await assert.rejects(review.submitReview({...draftInput, ask: approve}), /Disconnected after submitting/);
  const delivered = await create().submitReview({...draftInput, ask: approve});
  assert.equal(delivered.details.url, url + '#pullrequestreview-19');
  assert.equal(mutations.length, 2, 'lost responses do not create or submit again');
  assert.equal(saved.size, 0);
});

test('viewed-file progress and thread actions use GitHub’s account and exact pull request', async () => {
  const writes = [], pageInputs = [], approvals = [];
  let viewed = 'DISMISSED', resolved = false, currentHead = head;
  const refuse = (code, message) => Object.assign(Error(message), {code});
  const authored = {id: 'T_5', path: file, line: 22, diffSide: 'RIGHT', isOutdated: false, isResolved: false,
    viewerCanReply: true, viewerCanResolve: true, viewerCanUnresolve: true,
    original: {nodes: [{fullDatabaseId: '3947806551'}]}, recent: {totalCount: 2, nodes: [
      {id: 'C_1', body: 'Could you cover refunds?', author: {login: 'jules'}, url},
      {id: 'C_2', body: 'Minimized by a maintainer', isMinimized: true, url},
    ]}};
  const ok = reply => ({code: 0, stdout: JSON.stringify(reply)});
  const graph = data => ok({data});
  const run = async (_program, call) => {
    if (call[3] === 'repos/team/shop/pulls/17') return ok({number: 17, node_id: 'P_17', html_url: url, state: 'open',
      head: {sha: currentHead}, base: {sha: base, repo: {full_name: 'team/shop'}}, user: {login: 'jules'}});
    if (call[3] === 'repos/team/shop/pulls/17/files?per_page=100') return ok([[{filename: file, patch, status: 'modified'}]]);
    const payload = JSON.parse(await readFile(call.at(-1), 'utf8'));
    if (call[3] === '--method') {
      assert.deepEqual(call.slice(3, 6), ['--method', 'POST', 'repos/team/shop/pulls/17/comments/3947806551/replies']);
      writes.push(['reply', payload.body]);
      return ok({id: 188, html_url: url + '#discussion_r188'});
    }
    const {query, variables} = payload;
    if (query.startsWith('query')) {
      assert.equal(call[3], 'graphql');
      if (query.includes('files(first:')) {
        pageInputs.push(variables.after);
        const page = variables.after ? {pageInfo: {hasNextPage: false}, nodes: [{path: file, viewerViewedState: viewed}]}
          : {pageInfo: {hasNextPage: true, endCursor: 'next'}, nodes: [{path: 'unrelated.ts', viewerViewedState: 'UNVIEWED'}]};
        return graph({node: {id: 'P_17', files: page}});
      }
      if (query.includes('reviewThreads(first:')) return graph({node: {id: 'P_17', reviewThreads: {
        nodes: [{...authored, isResolved: resolved}], pageInfo: {hasNextPage: false},
      }}});
      return graph({node: {...authored, id: variables.id, isResolved: resolved, pullRequest: {id: variables.id === 'T_5' ? 'P_17' : 'other'}}});
    }
    const name = /\{(\w+)\(input:\$input\)/.exec(query)[1];
    writes.push([name, variables.input]);
    if (name === 'markFileAsViewed' || name === 'unmarkFileAsViewed') {
      viewed = name === 'markFileAsViewed' ? 'VIEWED' : 'UNVIEWED';
      return graph({[name]: {pullRequest: {id: 'P_17'}}});
    }
    resolved = name === 'resolveReviewThread';
    return graph({[name]: {thread: {id: 'T_5', isResolved: resolved}}});
  };
  const review = createReviews({run, github: {}, refuse, key: (u, id) => `${u}:${id}`, notify() {},
    readPr: async () => ({number: 17, url}), contextFor: async () => context});
  const activity = await review.activity(args({}));
  assert.deepEqual(pageInputs, [null, 'next']);
  assert.equal(activity.viewed[1].viewerViewedState, 'DISMISSED');
  assert.deepEqual(activity.threads[0].recent.nodes.map(comment => comment.id), ['C_1']);
  const act = input => review.operation({...args({head, base, ...input}), ask: async title => void approvals.push(title)});
  await assert.rejects(act({action: 'resolveThread', threadId: 'other'}), /not on the selected/);
  assert.equal(approvals.length, 0);
  await assert.rejects(review.operation({...args({head, base, action: 'markViewed', path: file}),
    ask: async () => { currentHead = 'c'.repeat(40); }}), /revision or GitHub account changed/);
  assert.deepEqual(writes, []);
  currentHead = head;

  await act({action: 'markViewed', path: file});
  assert.equal((await review.activity(args({}))).viewed.find(entry => entry.path === file).viewerViewedState, 'VIEWED');
  await act({action: 'markUnviewed', path: file});
  await act({action: 'resolveThread', threadId: 'T_5'});
  await act({action: 'reopenThread', threadId: 'T_5'});
  const reply = await act({action: 'replyThread', threadId: 'T_5', body: 'I will add that test.'});
  assert.equal(reply.url, url + '#discussion_r188');
  assert.match(approvals.at(-1), /RIGHT 22.*github\.com\/team\/shop#17 as @reviewer/);
  assert.deepEqual(writes, [
    ['markFileAsViewed', {pullRequestId: 'P_17', path: file}], ['unmarkFileAsViewed', {pullRequestId: 'P_17', path: file}],
    ['resolveReviewThread', {threadId: 'T_5'}], ['unresolveReviewThread', {threadId: 'T_5'}], ['reply', 'I will add that test.'],
  ]);
});
