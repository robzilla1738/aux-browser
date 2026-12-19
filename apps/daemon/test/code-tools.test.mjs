import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, realpathSync, rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

const {chatToolset} = await import(new URL('../src/engine/toolset.ts', import.meta.url).href);

const home = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'aux-code-tools-')));
after(() => rmSync(home, {recursive: true, force: true}));
const account = path.join(home, 'task/u/0'), repository = path.join(home, 'project'), plain = path.join(home, 'notes');
mkdirSync(path.join(repository, '.git', 'objects'), {recursive: true});
mkdirSync(path.join(repository, 'src'), {recursive: true});
mkdirSync(plain, {recursive: true});
const calls = [];
const act = name => async (input, ask) => {
  calls.push([name, input.action]);
  if (input.action === 'merge') await ask('Merge pull request #7 into main (squash): Fix', {number: 7});
  return {text: 'done', details: {}};
};
const host = {controlHome: path.join(home, 'control'), taskHome: path.join(home, 'task'), accountRoot: account, saveToolState() {}, code: {pullRequest: act('pull_request'), issue: act('issue')}};
const names = (cwd, extra = {}) => chatToolset({id: 'c', cwd, permissionMode: 'guard', ...extra}, host).names.filter(name => name === 'pull_request' || name === 'issue');

test('only a chat in a repository of the user’s is offered them', () => {
  assert.deepEqual(names(path.join(repository, 'src')), ['pull_request', 'issue']);
  assert.deepEqual(names(plain), [], 'a folder in no repository carries no text for them');
  assert.deepEqual(names(path.join(account, 'sessions/c')), [], 'nor Aux’s own task folder');
  assert.deepEqual(names(repository, {trigger: {type: 'onboarding'}}), []);
});

test('an outward action: at once in Full access; in Auto a card whose "always" keeps that action; refused in Read only', async () => {
  const cards = [];
  let verdict = 'deny', decision;
  const made = (permissionMode, extra = {}) => {
    const toolset = chatToolset({id: 'c', cwd: repository, permissionMode, ...extra}, host);
    toolset.bind({suspend: async (kind, toolCallId, request) => (cards.push([kind, toolCallId, request]), {verdict, ...decision ? {decision} : {}})});
    return toolset.tools.find(each => each.name === 'pull_request');
  };
  const full = made('full-access');
  assert.equal(full.executionMode, 'sequential');
  assert.equal((await full.execute('call-0', {action: 'merge'})).content[0].text, 'done');
  assert.equal(cards.length, 0, 'Full access asks nothing');
  const auto = made('guard');
  await assert.rejects(auto.execute('call-1', {action: 'merge'}), /Permission denied: the user did not allow pull_request/);
  verdict = 'allow';
  assert.equal((await auto.execute('call-2', {action: 'merge'})).content[0].text, 'done');
  decision = 'always-for-this-chat';
  await auto.execute('call-3', {action: 'merge'});
  await auto.execute('call-4', {action: 'merge'});
  assert.deepEqual(cards.map(([kind, id, request]) => [kind, id, request.once, request.scope, request.reason]), ['call-1', 'call-2', 'call-3'].map(id =>
    ['approval', id, undefined, {type: 'tool', tool: 'pull_request', args: {action: 'merge', number: 7}}, 'Merge pull request #7 into main (squash): Fix']), '"always" kept the merge for the chat');
  await auto.execute('call-5', {action: 'read'});
  assert.equal(cards.length, 3, 'a read asks nothing');
  await assert.rejects(made('read-only').execute('call-6', {action: 'merge'}), /This chat is Read only, so it changes nothing on GitHub\./);
  decision = undefined;
  assert.equal((await made('guard', {trigger: {type: 'user', headless: true}}).execute('call-7', {action: 'merge'})).content[0].text, 'done');
  assert.equal(cards.at(-1)[1], 'call-7', 'a headless chat’s card waits for the owner');
});
