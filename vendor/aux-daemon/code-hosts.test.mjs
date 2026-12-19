// Hermetic: GitLab and Bitbucket beside GitHub, from recorded replies: no network, no glab, no
// one's own git login.
import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {createBitbucket} from './namespaces/code-hosts-bitbucket.mjs';
import {createGitLab} from './namespaces/code-hosts-gitlab.mjs';
import {bitbucketPullRequest, glabHosts, gitlabPullRequest, gitlabRemarks, parseHostTask, parseRemote} from './namespaces/code-hosts.mjs';
import {pullRequestWatchMessage} from './namespaces/code-pull-requests.mjs';

test('a remote’s address names its host: ssh, https, ssh URLs with ports, self-hosted GitLab and nested groups', () => {
  const named = (remote, options) => {
    const host = parseRemote(remote, options);
    return host && [host.kind, host.host, host.path, host.url];
  };
  assert.deepEqual(named('git@github.com:o/r.git'), ['github', 'github.com', 'o/r', 'https://github.com/o/r']);
  assert.deepEqual(named('git@github-work:o/r.git'), ['github', 'github.com', 'o/r', 'https://github.com/o/r'], 'an ssh alias for GitHub');
  assert.deepEqual(named('https://github.example.com/o/r'), ['github', 'github.example.com', 'o/r', 'https://github.example.com/o/r'], 'GitHub Enterprise');
  assert.deepEqual(named('git@gitlab.com:group/sub/project.git'), ['gitlab', 'gitlab.com', 'group/sub/project', 'https://gitlab.com/group/sub/project']);
  assert.deepEqual(named('ssh://git@gitlab.example.com:2222/team/app.git'), ['gitlab', 'gitlab.example.com', 'team/app', 'https://gitlab.example.com/team/app'],
    'an ssh port is not the web’s');
  assert.deepEqual(named('https://gitlab.example.com:8443/team/app.git'), ['gitlab', 'gitlab.example.com:8443', 'team/app', 'https://gitlab.example.com:8443/team/app']);
  assert.deepEqual(named('git@code.acme.dev:team/app.git', {gitlabHosts: ['code.acme.dev']}), ['gitlab', 'code.acme.dev', 'team/app', 'https://code.acme.dev/team/app'],
    'a GitLab glab knows, whatever its name');
  assert.equal(parseRemote('git@code.acme.dev:team/app.git'), null);
  assert.deepEqual(named('git@bitbucket.org:workspace/repo.git'), ['bitbucket', 'bitbucket.org', 'workspace/repo', 'https://bitbucket.org/workspace/repo']);
  assert.deepEqual(named('https://someone@bitbucket.org/workspace/repo.git'), ['bitbucket', 'bitbucket.org', 'workspace/repo', 'https://bitbucket.org/workspace/repo']);
  for (const nothing of ['', '/local/path', 'file:///tmp/repo', 'git@bitbucket.org:a/b/c.git', 'https://gitlab.com/only'])
    assert.equal(parseRemote(nothing), null, nothing);
});

test('glab’s own host list and a pasted merge or pull request link', () => {
  const folder = mkdtempSync(path.join(tmpdir(), 'aux-glab-'));
  mkdirSync(path.join(folder, 'glab-cli'));
  writeFileSync(path.join(folder, 'glab-cli', 'config.yml'), 'git_protocol: ssh\nhosts:\n    gitlab.com:\n        token: x\n    code.acme.dev:\n        api_protocol: https\neditor: vim\n');
  assert.deepEqual(glabHosts({XDG_CONFIG_HOME: folder}), ['gitlab.com', 'code.acme.dev']);
  assert.deepEqual(glabHosts({XDG_CONFIG_HOME: path.join(folder, 'none')}), []);
  assert.deepEqual(parseHostTask('https://gitlab.com/group/sub/app/-/merge_requests/12'),
    {kind: 'gitlab', host: 'gitlab.com', owner: 'group/sub', name: 'app', path: 'group/sub/app', number: 12});
  assert.deepEqual(parseHostTask('https://bitbucket.org/ws/repo/pull-requests/7/overview'),
    {kind: 'bitbucket', host: 'bitbucket.org', owner: 'ws', name: 'repo', path: 'ws/repo', number: 7});
  assert.equal(parseHostTask('https://github.com/o/r/pull/1'), null);
  assert.equal(parseHostTask('https://gitlab.com/group/app/-/issues/3'), null);
});

const MR = {iid: 12, title: 'Add the thing', state: 'opened', draft: false, web_url: 'https://gitlab.com/g/app/-/merge_requests/12', sha: 'abc1234def', target_branch: 'main',
  detailed_merge_status: 'not_approved', has_conflicts: false, author: {username: 'ana'}, project_id: 4, id: 99,
  head_pipeline: {id: 77, status: 'running', web_url: 'https://gitlab.com/g/app/-/pipelines/77'}};
const DISCUSSIONS = [
  {notes: [{id: 1, system: false, resolvable: true, resolved: false, body: 'Rename this', author: {username: 'bo'}, created_at: '2026-12-09T10:00:00Z',
    updated_at: '2026-12-09T10:00:00Z', position: {new_path: 'src/a.ts'}}]},
  {notes: [{id: 2, system: true, body: 'added 1 commit', author: {username: 'ana'}, created_at: '2026-12-09T10:01:00Z'}]},
  {notes: [{id: 3, system: false, resolvable: true, resolved: true, body: 'Done', author: {username: 'ana'}, created_at: '2026-12-09T10:02:00Z', updated_at: '2026-12-09T10:05:00Z'}]},
];

test('glab’s merge request JSON becomes the card’s pull request, its jobs checks and its notes remarks', async () => {
  assert.deepEqual(gitlabPullRequest(MR, {unresolved: 1}),
    {number: 12, title: 'Add the thing', state: 'open', url: MR.web_url, checks: 'pending', review: 'review-required', unresolvedComments: 1});
  assert.equal(gitlabPullRequest({...MR, draft: true}).state, 'draft');
  assert.equal(gitlabPullRequest({...MR, state: 'merged', head_pipeline: {status: 'success'}}).checks, 'passing');
  assert.equal(gitlabPullRequest({...MR, state: 'closed', head_pipeline: null}).checks, null);
  assert.deepEqual(gitlabRemarks(DISCUSSIONS, MR.web_url).map(remark => [remark.id, remark.author.login, remark.path, remark.editedAt, remark.url]),
    [['1', 'bo', 'src/a.ts', null, `${MR.web_url}#note_1`], ['3', 'ana', null, '2026-12-09T10:05:00Z', `${MR.web_url}#note_3`]]);

  const calls = [];
  const replies = {
    'projects/g%2Fapp/merge_requests?source_branch=feature&order_by=updated_at&per_page=5': [{iid: 11, state: 'closed'}, {iid: 12, state: 'opened'}],
    'projects/g%2Fapp/merge_requests/12': MR, 'projects/g%2Fapp/merge_requests/12/discussions?per_page=100': DISCUSSIONS,
    'projects/g%2Fapp/pipelines/77/jobs?per_page=100': [{name: 'test', status: 'failed', web_url: 'https://gitlab.com/j/1', allow_failure: false},
      {name: 'lint', status: 'success', allow_failure: true}],
    user: {username: 'ana'}, 'projects/g%2Fapp/merge_requests': {iid: 13, web_url: 'https://gitlab.com/g/app/-/merge_requests/13'},
  };
  const run = async (command, args) => {
    calls.push([command, ...args]);
    const endpoint = args.at(-1);
    return endpoint in replies ? {code: 0, stdout: JSON.stringify(replies[endpoint]), stderr: ''} : {code: 1, stdout: '', stderr: 'glab: 404 Not Found'};
  };
  const gitlab = createGitLab({run}), host = {kind: 'gitlab', host: 'gitlab.com', path: 'g/app', url: 'https://gitlab.com/g/app'};
  assert.equal((await gitlab.pullRequest('/repo', host, 'feature')).number, 12, 'the open one first');
  assert.deepEqual(calls[0].slice(0, 4), ['glab', 'api', '--hostname', 'gitlab.com'], 'the person’s own glab login, on the repository’s server');
  const read = await gitlab.read({root: '/repo', host, number: 12});
  assert.deepEqual([read.state, read.baseBranch, read.detail.headSha, read.detail.viewer, read.detail.mergeability],
    ['OPEN', 'main', 'abc1234def', 'ana', 'unknown']);
  assert.deepEqual(read.detail.checks, [{name: 'test', url: 'https://gitlab.com/j/1', status: 'failure', required: true}, {name: 'lint', url: null, status: 'success', required: false}]);
  assert.equal(await gitlab.issues('/repo', host), null, 'no issues where the project keeps none');
  assert.deepEqual(await gitlab.create('/repo', host, {branch: 'feature', base: 'main', title: 'Add', body: 'Why', draft: true}),
    {number: 13, url: 'https://gitlab.com/g/app/-/merge_requests/13'});
  assert.deepEqual(calls.at(-1).slice(-11, -1), ['--method', 'POST', '--raw-field', 'source_branch=feature', '--raw-field', 'target_branch=main',
    '--raw-field', 'title=Draft: Add', '--raw-field', 'description=Why']);
});

test('Bitbucket’s pull request reply becomes the card’s, with git’s own login and never a prompt', async () => {
  const PR = {id: 7, title: 'Fix it', state: 'OPEN', draft: false, task_count: 2, links: {html: {href: 'https://bitbucket.org/ws/repo/pull-requests/7'}},
    source: {commit: {hash: 'beef1234cafe'}}, destination: {branch: {name: 'main'}, repository: {uuid: '{r-1}'}}, author: {nickname: 'cy'}};
  const STATUSES = {values: [{key: 'build', name: 'Build', state: 'SUCCESSFUL', url: 'https://ci/1'}, {key: 'e2e', state: 'INPROGRESS'}]};
  assert.deepEqual(bitbucketPullRequest(PR, STATUSES.values),
    {number: 7, title: 'Fix it', state: 'open', url: PR.links.html.href, checks: 'pending', unresolvedComments: 2});
  assert.equal(bitbucketPullRequest({...PR, state: 'DECLINED'}).state, 'closed');
  assert.equal(bitbucketPullRequest({...PR, state: 'MERGED'}, [{state: 'FAILED'}]).checks, 'failing');

  const runs = [], requests = [];
  const run = async (command, args, options) => (runs.push({command, args, options}), {code: 0, stdout: 'protocol=https\nhost=bitbucket.org\nusername=cy\npassword=app-pass\n', stderr: ''});
  const replies = {
    '/repositories/ws/repo/pullrequests/7': PR, '/repositories/ws/repo/pullrequests/7/statuses?pagelen=50': STATUSES,
    '/repositories/ws/repo/pullrequests/7/comments?pagelen=100&sort=-updated_on': {values: [{id: 5, content: {raw: 'Nit'}, user: {nickname: 'dee'},
      created_on: '2026-12-09T09:00:00Z', updated_on: '2026-12-09T09:00:00Z', inline: {path: 'a.py'}, links: {html: {href: 'https://bitbucket.org/c/5'}}}]},
    '/user': {nickname: 'cy'},
  };
  const fetch = async (url, init) => {
    requests.push({url, init});
    const endpoint = url.replace('https://api.bitbucket.org/2.0', '');
    if (endpoint.startsWith('/repositories/ws/repo/pullrequests?')) return new Response(JSON.stringify({values: [{id: 6, state: 'DECLINED'}, {id: 7, state: 'OPEN'}]}));
    if (endpoint.startsWith('/repositories/ws/repo/issues')) return new Response(JSON.stringify({type: 'error', error: {message: 'No tracker'}}), {status: 404});
    return endpoint in replies ? new Response(JSON.stringify(replies[endpoint])) : new Response('{}', {status: 500});
  };
  const bitbucket = createBitbucket({run, fetch}), host = {kind: 'bitbucket', host: 'bitbucket.org', path: 'ws/repo', url: 'https://bitbucket.org/ws/repo'};
  assert.equal((await bitbucket.pullRequest('/repo', host, 'fix/"it"')).number, 7);
  assert.match(decodeURIComponent(requests[0].url), /q=source\.branch\.name="fix\/\\"it\\""/, 'the branch quoted in the query');
  assert.equal(requests[0].init.headers.Authorization, `Basic ${Buffer.from('cy:app-pass').toString('base64')}`);
  assert.deepEqual(runs[0].args, ['-c', 'core.askPass=', 'credential', 'fill']);
  assert.deepEqual([runs[0].options.env.GIT_TERMINAL_PROMPT, runs[0].options.env.GCM_INTERACTIVE], ['0', 'never']);
  const read = await bitbucket.read({root: '/repo', host, number: 7});
  assert.deepEqual([read.state, read.baseBranch, read.detail.headSha, read.detail.viewer, read.remarks[0].path, read.remarks[0].body],
    ['OPEN', 'main', 'beef1234cafe', 'cy', 'a.py', 'Nit']);
  assert.equal(await bitbucket.issues('/repo', host), null, 'no tracker, no issues');
  assert.equal(runs.length, 1, 'git is asked once for its login');
});

test('the watch message names GitLab and its merge requests, and GitHub’s stays as it was', () => {
  const report = {finalState: 'MERGED', changes: []};
  assert.equal(pullRequestWatchMessage({number: 3, url: 'u', report}), 'Pull request #3 (u) was merged on GitHub. Aux stopped watching it.');
  assert.equal(pullRequestWatchMessage({number: 3, url: 'u', report, host: 'gitlab'}), 'Merge request !3 (u) was merged on GitLab. Aux stopped watching it.');
  assert.match(pullRequestWatchMessage({number: 3, url: 'u', report: {changes: [{kind: 'conflict'}]}, host: 'bitbucket', baseBranch: 'main'}),
    /^Update on pull request #3 \(u\)[\s\S]*Treat Bitbucket remarks/);
});
