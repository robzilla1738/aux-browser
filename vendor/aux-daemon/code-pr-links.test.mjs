import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {createPullRequestLinks} from './namespaces/code-pr-links.mjs';

test('links survive a chat moving, archive and GitHub repository rename, and related lookup requires exact identity', async t => {
  const folder = mkdtempSync(path.join(tmpdir(), 'aux-pr-links-'));
  t.after(() => rmSync(folder, {recursive: true, force: true}));
  const file = path.join(folder, 'links');
  writeFileSync(file, '{}');
  const readAll = () => JSON.parse(readFileSync(file, 'utf8'));
  const store = {
    read: (accountId, sessionId) => readAll()[accountId]?.[sessionId],
    account: accountId => Object.entries(readAll()[accountId] ?? {}).map(([sessionId, links]) => ({sessionId, links})),
    update: (accountId, sessionId, apply) => {
      const data = readAll(), chats = data[accountId] ??= {};
      chats[sessionId] = apply(chats[sessionId]);
      writeFileSync(file, JSON.stringify(data));
      return chats[sessionId];
    },
  };
  const first = {id: 'one', title: 'Fix checkout', projectId: 'retail', cwd: '/missing/branch'};
  const archived = {id: 'archived', title: 'Earlier checkout work', archivedAt: new Date(), projectId: 'retail'};
  const personal = {id: 'personal', title: 'Personal repo', projectId: 'personal'};
  const legacy = {id: 'legacy', title: 'Old', toolState: {code: {pullRequest: {host: 'github.com', owner: 'team', repository: 'shop', number: 17}}}};
  const close = {id: 'closed', incognito: true, title: 'Private'};
  const sessions = new Map([[1, [first, archived, legacy, close]], [2, [personal]]]);
  const refuse = (code, message) => Object.assign(Error(message), {code});
  const url = (repo, number = 17) => `https://github.com/${repo}/pull/${number}`;
  const pr = (repo, repositoryId, pullRequestId, number = 17) => ({number, node_id: pullRequestId, html_url: url(repo, number),
    title: `Review ${repo}`, base: {repo: {full_name: repo, node_id: repositoryId}}});
  const responses = new Map([
    ['repos/team/shop/pulls/17', pr('team/shop', 'repo-a', 'pr-a')],
    ['repos/team/shop/pulls/18', pr('team/shop', 'repo-a', 'pr-b', 18)],
    ['repos/other/shop/pulls/17', pr('other/shop', 'repo-b', 'pr-c')],
    ['repos/team/storefront/pulls/17', pr('team/storefront', 'repo-a', 'pr-a')],
  ]);
  const calls = [];
  const create = () => createPullRequestLinks({store, sessions: {get: (accountId, id) => sessions.get(accountId)?.find(chat => chat.id === id)},
    github: {accountOf: (_id, chat) => chat.projectId === 'retail' ? 'work' : null, environment: async (_, login) => ({login})},
    run: async (_, args, {env}) => {
      calls.push([args[3], env.login]);
      const found = responses.get(args[3]);
      return found ? {code: 0, stdout: JSON.stringify(found)} : {code: 1};
    }, notify() {}, refuse});

  const firstRun = create();
  assert.equal(firstRun.list(1, legacy.id).olderUrl, url('team/shop'));
  assert.deepEqual(await firstRun.related(1, url('team/shop')), [], 'a historical address alone cannot be suggested as a matching chat');
  await firstRun.add(1, first.id, url('team/shop'));
  await firstRun.add(1, first.id, url('team/shop', 18));
  await firstRun.add(1, archived.id, url('team/shop'));
  await firstRun.add(2, personal.id, url('team/shop'));
  await assert.rejects(firstRun.add(1, close.id, url('team/shop')), {code: 'FORBIDDEN'});

  first.projectId = 'moved';
  first.cwd = '/different/checkout';
  const reopened = create();
  assert.equal(reopened.list(1, first.id).links.length, 2);
  assert.deepEqual(await reopened.related(1, url('other/shop')), []);
  assert.deepEqual((await reopened.related(1, url('team/shop') + '#discussion_r11')).map(({id, archived}) => [id, archived]),
    [[first.id, false], [archived.id, true]]);
  assert.ok(calls.some(([route, login]) => route === 'repos/team/shop/pulls/17' && login === 'work'));
  assert.deepEqual((await reopened.related(2, url('team/shop'))).map(chat => chat.id), [personal.id]);

  assert.equal((await reopened.related(1, url('team/storefront'))).length, 2);
  assert.ok(reopened.list(1, first.id).links.some(link => link.url === url('team/storefront')), 'keep the refreshed canonical address');
  responses.set('repos/team/shop/pulls/17', pr('team/shop', 'recreated', 'different'));
  assert.deepEqual(await reopened.related(1, url('team/shop')), [], 'reusing the old URL does not match a different repository or PR');
  const other = reopened.remove(1, first.id, {repositoryId: 'repo-a', pullRequestId: 'pr-a'});
  assert.equal(other.links.length, 1);
  assert.deepEqual((await reopened.related(1, url('team/storefront'))).map(chat => chat.id), [archived.id]);
});
