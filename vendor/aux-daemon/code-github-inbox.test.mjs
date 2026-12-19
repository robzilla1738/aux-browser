import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {createGitHubInbox} from './namespaces/code-github-inbox.mjs';
import {git} from './namespaces/code-git.mjs';
import {createPullRequestLinks} from './namespaces/code-pr-links.mjs';

test('the GitHub inbox keeps saved scope and searches the exact base repo and viewer with durable chat links', async t => {
  const scratch = mkdtempSync(path.join(tmpdir(), 'aux-github-inbox-'));
  t.after(() => rmSync(scratch, {recursive: true, force: true}));
  const workspacePath = folder => path.join(scratch, folder);
  const checkout = (folder, remotes) => {
    execFileSync('git', ['init', '--quiet', workspacePath(folder)]);
    for (const [remote, url] of Object.entries(remotes)) execFileSync('git', ['-C', workspacePath(folder), 'remote', 'add', remote, url]);
    return workspacePath(folder);
  };
  const githubUrl = repo => `https://github.com/${repo}`;
  const team = {id: 'team', name: 'Design system', workspacePath: checkout('team', {
    origin: githubUrl('dev/components-fork'), upstream: githubUrl('studio/components'),
  })};
  const personal = {id: 'personal', name: 'Reading list', workspacePath: checkout('personal', {project: githubUrl('dev/books')})};
  const ignored = {id: 'ignored', name: 'Never opted in', workspacePath: checkout('others', {origin: githubUrl('third/records')})};
  const bad = {id: 'bad', name: 'Unavailable', workspacePath: checkout('bad', {origin: githubUrl('hidden/project')})};
  const archived = {...ignored, id: 'archived', archivedAt: new Date()};
  const projects = new Map([[8, [team, personal, ignored, bad, archived]], [9, [{...team, id: 'private'}]]]);
  const projectStore = {list: id => projects.get(id), get: (accountId, id) => projects.get(accountId)?.find(project => project.id === id)};
  const file = path.join(scratch, 'settings.json');
  const settings = accountId => ({
    get: key => JSON.parse(readFileSync(file, 'utf8'))[accountId]?.[key],
    set: (key, apply) => {
      const state = JSON.parse(readFileSync(file, 'utf8')), account = state[accountId] ??= {};
      account[key] = apply(account[key]);
      writeFileSync(file, JSON.stringify(state));
    },
    setAsync: async (key, apply) => {
      const state = JSON.parse(readFileSync(file, 'utf8')), account = state[accountId] ??= {};
      account[key] = apply(account[key]);
      writeFileSync(file, JSON.stringify(state));
    },
  });
  writeFileSync(file, '{}');
  const viewers = {work: {id: 'viewer-work', login: 'work'}, personal: {id: 'viewer-personal', login: 'personal'}};
  const github = {
    accountOf: (account, chat) => account === 8 && chat.projectId === 'team' ? 'work' : null,
    environment: async (_root, login) => ({viewer: login ?? 'personal'}),
  };
  const linked = {provider: 'github', host: 'github.com', repositoryId: 'repo-design', pullRequestId: 'pr-31'};
  const related = createPullRequestLinks({
    store: {account: id => id === 8 ? [
      {sessionId: 'active', links: [linked]}, {sessionId: 'previous', links: [linked]}, {sessionId: 'private', links: [linked]},
      {sessionId: 'old-url', links: [{...linked, repositoryId: 'different'}]},
    ] : []},
    sessions: {get: (id, chat) => id === 8 ? {id: chat, title: chat, projectId: 'moved', archivedAt: chat === 'previous' ? new Date() : undefined,
      incognito: chat === 'private'} : undefined},
  });
  const reply = value => ({code: 0, stdout: JSON.stringify(value), stderr: ''});
  const calls = [];
  const run = async (command, args, {cwd, env}) => {
    assert.equal(command, 'gh');
    assert.equal(args[0], 'api');
    calls.push({cwd, viewer: env.viewer, args});
    if (args[1] === '--hostname') {
      assert.equal(args[2], 'github.com');
      const localName = args[3].replace(/^repos\//, '');
      const actualName = localName === 'studio/components' ? 'studio/design-system' : localName;
      if (localName === 'hidden/project') return {code: 1, stderr: 'HTTP 404'};
      return reply({html_url: githubUrl(actualName), full_name: actualName, node_id: env.viewer === 'work' ? 'repo-design' : 'repo-personal'});
    }
    assert.equal(args[1], 'graphql');
    const field = name => args.find(arg => arg.startsWith(name + '='))?.slice(name.length + 1);
    const repo = `${field('owner')}/${field('name')}`, isIssue = field('filter').includes('is:issue');
    const repository = {id: env.viewer === 'work' ? 'repo-design' : 'repo-personal', nameWithOwner: repo};
    const kind = isIssue ? 'issues' : 'pull';
    const item = (number, extra) => ({__typename: isIssue ? 'Issue' : 'PullRequest', id: isIssue ? `issue-${number}` : `pr-${number}`,
      title: `Item ${number}`, url: `${githubUrl(repo)}/${kind}/${number}`, number, state: 'OPEN', repository, ...extra});
    assert.match(field('filter'), new RegExp(`^repo:${repo} is:open .* sort:updated-desc$`));
    return reply({data: {viewer: viewers[env.viewer], repository,
      search: {nodes: field('after') ? [item(32)] : [
        item(31), item(35, {repository: {...repository, id: 'other'}}),
        item(36, {url: `${githubUrl('another/repo')}/${kind}/36`}), item(37, {state: 'CLOSED'}),
        item(38, {url: 'https://example.test/other/repo/pull/38'}),
      ], pageInfo: {hasNextPage: !field('after'), endCursor: 'p2'}}}});
  };
  const refuse = (code, message) => Object.assign(Error(message), {code});
  const createInbox = () => createGitHubInbox({services: {settings, ProjectStore: projectStore}, git, github, run, prLinks: related, refuse});
  const first = createInbox();
  assert.deepEqual(await first.items(8, 'reviews'), []);
  assert.deepEqual(calls, []);
  await assert.rejects(first.save(8, {projectIds: ['private']}), {code: 'BAD_REQUEST'});
  await assert.rejects(first.save(8, {projectIds: ['archived']}), {code: 'BAD_REQUEST'});
  await first.save(8, {projectIds: ['team', 'personal', 'bad', 'team']});
  await first.save(8, {view: 'failing'});
  const inbox = createInbox();
  assert.equal(inbox.config(8).view, 'failing');
  assert.deepEqual(inbox.config(8).chosen, ['team', 'personal', 'bad']);
  assert.deepEqual(inbox.config(9).chosen, []);
  const [teamPage, personalPage, unavailable] = await inbox.items(8, 'reviews');
  assert.deepEqual([teamPage.repository, teamPage.login, personalPage.repository, personalPage.login],
    ['studio/design-system', 'work', 'dev/books', 'personal']);
  assert.equal(teamPage.rows.length, 1);
  assert.deepEqual(teamPage.rows[0].chats.map(chat => [chat.id, chat.archived]), [['active', false], ['previous', true]]);
  assert.deepEqual(personalPage.rows[0].chats, [], 'the same pull request number in another repo has no related chats');
  assert.equal(unavailable.error, 'access');
  const more = {projectId: 'team', scope: teamPage.scope, cursor: teamPage.cursor};
  assert.deepEqual((await inbox.items(8, 'reviews', more))[0].rows.map(row => row.number), [32]);
  assert.equal((await inbox.items(8, 'issues', more))[0].error, 'changed');
  viewers.work = {...viewers.work, id: 'new-viewer-same-login'};
  assert.equal((await inbox.items(8, 'reviews', more))[0].error, 'changed');
  await assert.rejects(inbox.items(8, 'reviews', {...more, projectId: 'ignored'}), {code: 'BAD_REQUEST'});
  assert.deepEqual((await inbox.items(8, 'issues'))[0].rows[0].chats, []);
  await inbox.items(8, 'failing');
  const filters = calls.flatMap(call => call.args.filter(arg => arg.startsWith('filter=')));
  assert.ok(filters.some(filter => filter.includes('draft:false review-requested:@me')));
  assert.ok(filters.some(filter => filter.includes('is:pr author:@me status:failure')));
  assert.ok(filters.some(filter => filter.includes('is:issue assignee:@me')));
  assert.ok(calls.every(call => call.cwd !== ignored.workspacePath), 'an unselected Project sends no GitHub request');
});
