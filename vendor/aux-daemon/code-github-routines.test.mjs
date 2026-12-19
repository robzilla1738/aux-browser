import assert from 'node:assert/strict';
import test from 'node:test';
import {checkCompletionEvents, createGitHubRoutineTriggers} from './namespaces/code-github-routines.mjs';

test('a device routine only accepts future matching checks for its exact Project, repository and account', async () => {
  const start = Date.UTC(2026, 10, 23), delivery = [];
  let activeAccount = 'work', usable = true, remotes = 'studio/shop';
  let data = {};
  const project = {id: 'store', workspacePath: '/fixture'};
  const routine = {projectId: project.id, status: 'active', metadata: {}};
  const services = {
    githubRoutines: {get: (account, id) => account === 7 && id === 'routine' && usable ? {...routine, metadata: {githubTrigger: data[account]?.[id]}} : undefined,
      run: (...args) => delivery.push(args), rules: account => data[account] ?? {},
      save: (account, id, rule) => { if (rule) data[account] = {...data[account], [id]: rule}; else delete data[account]?.[id]; },
    },
    ProjectStore: {get: (_account, id) => id === project.id ? project : undefined},
  };
  const git = async (_root, args) => args[0] === 'remote' ? {code: 0, stdout: `origin git@github.com:${remotes}.git (fetch)`}
    : {code: 1, stdout: ''};
  const github = {accountOf: () => activeAccount, environment: async (_root, login) => ({login: login ?? 'personal'}),
    pinEnvironment: async (_root, env) => env, viewer: async (_root, env) => env.login};
  const run = async (_tool, args, {env}) => {
    assert.deepEqual([args[3], env.login], ['repos/studio/shop', 'work']);
    return {code: 0, stdout: JSON.stringify({node_id: 'repo-stable-id', full_name: 'studio/shop', html_url: 'https://github.com/studio/shop'})};
  };
  const refuse = (code, message) => Object.assign(Error(message), {code});
  const make = () => createGitHubRoutineTriggers({services, github, git, run, refuse, now: () => start});
  const first = make();
  assert.deepEqual(first.get(8, 'routine'), {available: false, trigger: null});
  await assert.rejects(first.save(8, 'routine', {outcome: 'failure'}), {code: 'PRECONDITION_FAILED'});
  await first.save(7, 'routine', {outcome: 'failure', check: 'Unit tests', branch: 'main'});
  const restarted = make();
  assert.equal(restarted.usesProject(7, project.id), true);
  assert.equal(restarted.get(7, 'routine').trigger.login, 'work');
  const scope = {projectId: project.id, repositoryId: 'repo-stable-id', pullRequestId: 'pr-id', head: 'a'.repeat(40),
    login: 'work', url: 'https://github.com/studio/shop/pull/12', number: 12, branch: 'main'};
  const pass = {id: 'unit-1', name: 'Unit tests', outcome: 'success', at: new Date(start + 5000).toISOString()};
  const fail = {...pass, id: 'unit-2', outcome: 'failure'};
  assert.deepEqual(checkCompletionEvents(undefined, [fail], scope), []);
  assert.deepEqual(checkCompletionEvents([fail], [fail], scope), []);
  const [event] = checkCompletionEvents([pass], [pass, fail], scope);
  assert.equal(checkCompletionEvents([pass], [fail], scope)[0].id, event.id);
  assert.notEqual(checkCompletionEvents([], [{...fail, id: 'unit-3'}], scope)[0].id, event.id);
  for (const mismatch of [{projectId: 'another'}, {repositoryId: 'recycled-name'}, {login: 'personal'}, {branch: 'dev'},
    {name: 'Lint'}, {outcome: 'success'}, {at: new Date(start - 1000).toISOString()}])
    await restarted.deliver(7, {...event, ...mismatch});
  assert.equal(delivery.length, 0);
  remotes = 'studio/different';
  await restarted.deliver(7, event);
  assert.equal(delivery.length, 0);
  remotes = 'studio/shop';
  activeAccount = 'personal';
  await restarted.deliver(7, event);
  assert.equal(delivery.length, 0);
  activeAccount = 'work';
  await restarted.deliver(7, event);
  assert.deepEqual(delivery, [[7, 'routine', event]]);
  await restarted.save(7, 'routine', null);
  assert.equal(restarted.usesProject(7, project.id), false);
  usable = false;
  await restarted.deliver(7, event);
  assert.equal(delivery.length, 1);
});
