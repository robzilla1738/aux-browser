import assert from 'node:assert/strict';
import test from 'node:test';
import {createAgentCode} from './namespaces/code-agent.mjs';
import {createGitHub} from './namespaces/code-github.mjs';

const pr = (number, title, state = 'OPEN', isDraft = false) => ({number, title, url: `https://github.com/owner/repo/pull/${number}`, state, isDraft, headRefName: `branch-${number}`, baseRefName: 'main', author: {login: 'alice'}});
const LISTED = [pr(42, 'Fix the parser'), pr(41, 'Draft: new composer', 'OPEN', true), pr(7, 'Old work', 'MERGED')];

function agentWith(run, {remote = 'git@github.com:owner/repo.git', login = null} = {}) {
  const refuse = (_code, message) => Error(message);
  const github = createGitHub({run, refuse, services: {settings: () => ({get: () => (login ? {project: login} : {})})}});
  return createAgentCode({
    services: {}, refuse, run, github,
    repoOf: async () => ({}),
    baseOf: async () => 'main',
    git: async (_root, args) => args[0] === 'remote' ? {code: 0, stdout: `origin ${remote} (fetch)\norigin ${remote} (push)`}
      : args[0] === 'rev-parse' ? {code: 0, stdout: 'main'} : {code: 1, stdout: ''},
  });
}

test('the # list: linked first, digits match a number, words search GitHub', async () => {
  const calls = [];
  const run = async (file, args) => {
    assert.equal(file, 'gh');
    calls.push(args);
    if (args[1] === 'view') return args[2] === '1234' ? {code: 0, stdout: JSON.stringify(pr(1234, 'Very old'))} : {code: 1, stdout: '', stderr: 'no pull requests found'};
    return {code: 0, stdout: JSON.stringify(LISTED)};
  };
  const agent = agentWith(run);
  const chat = {id: 'chat', projectId: null};
  const all = await agent.pullRequests(1, chat, '/repo', '', [{number: 7}, {owner: 'other', repository: 'repo', number: 41}]);
  assert.deepEqual(all.pullRequests.map(row => [row.number, row.state, row.linked]), [[7, 'merged', true], [42, 'open', false], [41, 'draft', false]]);
  assert.deepEqual(all.pullRequests[0], {number: 7, title: 'Old work', url: 'https://github.com/owner/repo/pull/7', state: 'merged', head: 'branch-7', base: 'main', repository: 'owner/repo', author: 'alice', linked: true});
  assert.deepEqual(calls[0], ['pr', 'list', '--state', 'all', '--limit', '30', '--json', 'number,title,url,state,isDraft,headRefName,baseRefName,author', '--repo', 'github.com/owner/repo']);

  calls.length = 0;
  assert.deepEqual((await agent.pullRequests(1, chat, '/repo', '4')).pullRequests.map(row => row.number), [42, 41]);
  assert.deepEqual(calls.map(args => args[1]), ['list', 'view'], 'a number the list lacks is read whole');
  assert.deepEqual((await agent.pullRequests(1, chat, '/repo', '1234')).pullRequests.map(row => row.number), [1234]);

  calls.length = 0;
  await agent.pullRequests(1, chat, '/repo', ' parser ');
  assert.deepEqual(calls[0].slice(0, 8), ['pr', 'list', '--state', 'all', '--limit', '30', '--search', 'parser']);
});

test('the # list says why it has none', async () => {
  const chat = {id: 'chat', projectId: null};
  assert.deepEqual(await agentWith(async () => ({code: 0, stdout: '[]'}), {remote: 'git@gitlab.com:owner/repo.git'}).pullRequests(1, chat, '/repo'), {pullRequests: [], reason: 'not-github'});
  assert.deepEqual(await agentWith(async () => ({code: 127, stdout: '', stderr: 'gh isn’t installed on this Mac.'})).pullRequests(1, chat, '/repo'), {pullRequests: [], reason: 'gh-missing'});
  assert.deepEqual(await agentWith(async () => ({code: 4, stdout: '', stderr: 'To get started with GitHub CLI, please run:  gh auth login'})).pullRequests(1, chat, '/repo'), {pullRequests: [], reason: 'signed-out'});
  assert.deepEqual(await agentWith(async () => ({code: 1, stdout: ''}), {login: 'alice'}).pullRequests(1, {id: 'chat', projectId: 'project'}, '/repo'), {pullRequests: [], reason: 'signed-out'});
  await assert.rejects(agentWith(async () => ({code: 1, stdout: '', stderr: 'HTTP 502'})).pullRequests(1, chat, '/repo'), /HTTP 502/);
});
