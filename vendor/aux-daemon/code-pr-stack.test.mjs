import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readPullRequestStack} from './namespaces/code-pr-stack.mjs';

const HEAD = 'a'.repeat(40), LOWER = 'b'.repeat(40), BASE = 'c'.repeat(40);
const repo = {host: 'github.com', owner: 'owner', name: 'repo', number: 22};
const refuse = (code, message) => Object.assign(new Error(message), {code});
const status = (position, number, head, changes = {}) => ({position, pullRequest: {number, title: `Layer ${position}`,
  url: `https://github.com/owner/repo/pull/${number}`, headRefOid: head, headRefName: `branch-${position}`, baseRefName: 'main', state: 'OPEN', ...changes}});
const lower = status(1, 21, LOWER, {mergeStateStatus: 'BLOCKED', commits: {nodes: [{commit: {oid: LOWER, statusCheckRollup: {state: 'FAILURE'}}}]}});
const upper = status(2, 22, HEAD, {mergeQueueEntry: {position: 2, state: 'AWAITING_CHECKS'}, commits: {nodes: [{commit: {oid: LOWER, statusCheckRollup: {state: 'FAILURE'}}}]}});
const stack = (nodes, {next, head = HEAD, id = 'stack', name = 'owner/repo'} = {}) => ({data: {repository: {nameWithOwner: name,
  pullRequest: {number: 22, headRefOid: head, baseRefOid: BASE, stack: {id, number: 5, size: 2, baseRefName: 'main', entries: {nodes, pageInfo: {hasNextPage: !!next, endCursor: next}}}}}}});
const input = {root: '/repository', env: {GH_TOKEN: 'fixture-token'}, repository: repo, expectedHead: HEAD, expectedBase: BASE, refuse};
const answered = (value, code = 0) => ({code, stdout: JSON.stringify(value)});

test('GitHub stack pages verify the pinned PR, identify an earlier layer and use only checks for the exact head', async () => {
  const seen = [];
  const result = await readPullRequestStack({...input, async run(name, args, options) {
    assert.equal(name, 'gh');
    assert.deepEqual(options.env, input.env);
    seen.push(args);
    return args.includes('after=p-2') ? answered(stack([upper])) : answered(stack([lower], {next: 'p-2'}));
  }});
  assert.equal(seen.length, 2);
  assert.ok(seen[0].includes('owner=owner'));
  assert.ok(seen[0].includes('name=repo'));
  assert.ok(seen[0].includes('number=22'));
  assert.deepEqual({kind: result.kind, number: result.number, current: result.selected, prerequisite: result.prerequisite},
    {kind: 'stack', number: 5, current: 2, prerequisite: 21});
  assert.deepEqual(result.layers.map(layer => [layer.number, layer.checks, layer.queue?.position]), [[21, 'FAILURE', undefined], [22, undefined, 2]]);
});

test('the stack read rejects changes to its membership, foreign repository layers and repeated cursors', async () => {
  const run = fn => args => readPullRequestStack({...input, run: async (_, argv) => answered(fn(argv, args))});
  await assert.rejects(run(argv => argv.includes('after=next') ? stack([upper], {id: 'other'}) : stack([lower], {next: 'next'}))(), {code: 'CONFLICT'});
  const foreign = status(2, 22, HEAD, {url: 'https://github.com/fork/repo/pull/22'});
  await assert.rejects(run(() => stack([lower, foreign]))(), {code: 'CONFLICT'});
  await assert.rejects(run(() => stack([lower], {next: 'again'}))(), {code: 'CONFLICT'});
  await assert.rejects(run(() => stack([lower, upper], {head: LOWER}))(), {code: 'CONFLICT'});
});

test('no stack and a GitHub version without stack fields are distinct', async () => {
  const result = await readPullRequestStack({...input, run: async () => answered({data: {repository: {nameWithOwner: 'owner/repo',
    pullRequest: {number: 22, headRefOid: HEAD, baseRefOid: BASE, stack: null}}}})});
  assert.deepEqual(result, {kind: 'single'});
  assert.deepEqual(await readPullRequestStack({...input, run: async () => answered({errors: [{type: 'undefinedField', path: ['stack']}]}, 1)}), {kind: 'unsupported'});
});
