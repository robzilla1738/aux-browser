import assert from 'node:assert/strict';
import test from 'node:test';
import {createAgentCode} from './namespaces/code-agent.mjs';
import {createGitHub} from './namespaces/code-github.mjs';

test('issue triage keeps the confirmed repository, login and exact fields for every write', async () => {
  const writes = [], cards = [];
  let login = 'alice', chosen = null, repositoryId = 'repo-id', state = 'OPEN', timestamp = 1;
  const session = {id: 'chat', projectId: 'project', permissionMode: 'auto'};
  const run = async (file, args, {env}) => {
    assert.equal(file, 'gh');
    if (args[0] === 'auth') return {code: 0, stdout: `fixture-${args.includes('--user') ? args.at(-1) : login}`};
    if (args[0] === 'api') {
      const viewer = env?.GH_TOKEN?.replace('fixture-', '') ?? login;
      if (args[3] === 'repos/owner/repo') return {code: 0, stdout: JSON.stringify({node_id: repositoryId, full_name: 'owner/repo', html_url: 'https://github.com/owner/repo'})};
      if (args[4] === '--jq') return {code: 0, stdout: viewer};
      return {code: 0, stdout: JSON.stringify({node_id: `viewer-${viewer}`, login: viewer})};
    }
    if (args[1] === 'view') return {code: 0, stdout: JSON.stringify({id: 'issue-id', number: 19, title: 'Current bug', body: 'Old body',
      url: 'https://github.com/owner/repo/issues/19', updatedAt: String(timestamp), state, labels: [], assignees: []})};
    if (args[1] === 'close') state = 'CLOSED';
    if (args[1] === 'reopen') state = 'OPEN';
    timestamp++;
    writes.push({args, token: env?.GH_TOKEN});
    return {code: 0, stdout: 'https://github.com/owner/repo/issues/19'};
  };
  const refuse = (_code, message) => Error(message);
  const github = createGitHub({run, refuse, services: {settings: () => ({get: () => ({project: chosen})})}});
  const agent = createAgentCode({
    services: {},
    repoOf: async () => ({session, root: '/repo'}),
    baseOf: async () => 'main',
    git: async (_root, args) => args[0] === 'remote'
      ? {code: 0, stdout: 'origin git@github.com:owner/repo.git (fetch)\norigin git@github.com:owner/repo.git (push)'}
      : args[0] === 'rev-parse' ? {code: 0, stdout: 'main'} : {code: 1, stdout: ''},
    refuse, run, github,
  });
  const invoke = (input, ask = async (text, target) => cards.push({text, target})) => agent.issue(1, session.id, input, ask);
  await invoke({action: 'create', title: 'New bug', body: '--literal text'});
  await invoke({action: 'edit', number: 19, body: '', addLabels: ['browser, mobile'], removeLabels: ['old'], addAssignees: ['@me'], removeAssignees: ['bob']});
  await invoke({action: 'close', number: 19, reason: 'not planned'});
  await invoke({action: 'reopen', number: 19});
  assert.deepEqual(writes.map(({args}) => args), [
    ['issue', 'create', '--title=New bug', '--body=--literal text', '--repo', 'github.com/owner/repo'],
    ['issue', 'edit', '19', '--body=', '--add-label="browser, mobile"', '--remove-label="old"', '--add-assignee="@me"', '--remove-assignee="bob"', '--repo', 'github.com/owner/repo'],
    ['issue', 'close', '19', '--reason=not planned', '--repo', 'github.com/owner/repo'],
    ['issue', 'reopen', '19', '--repo', 'github.com/owner/repo'],
  ]);
  assert.equal(cards.length, 4);
  assert.deepEqual(cards[1].target, {repository: 'owner/repo', login: 'alice', number: 19});
  assert.match(cards[1].text, /Description:\n\(empty\)[\s\S]*Assign: @me/);
  await assert.rejects(invoke({action: 'edit', number: 19}), /Give at least one issue change/);
  await assert.rejects(invoke({action: 'close', number: 19}, async () => { login = 'other'; }), /active login.*changed/);
  await assert.rejects(invoke({action: 'close', number: 19}, async () => { throw Error('Declined'); }), /Declined/);
  chosen = 'project-user';
  await invoke({action: 'comment', number: 19, body: 'Reviewed.'});
  assert.equal(writes.at(-1).token, 'fixture-project-user');
  assert.equal(cards.at(-1).target.login, 'project-user');
  await assert.rejects(invoke({action: 'close', number: 19}, async () => { chosen = null; }), /active login.*changed/);
  session.permissionMode = 'read-only';
  await assert.rejects(invoke({action: 'reopen', number: 19}), /Read only/);
  assert.equal(writes.length, 5);

  session.permissionMode = 'auto';
  const draft = {action: 'edit', number: 19, body: 'Updated evidence', addLabels: ['work, review']};
  const detail = await agent.issueWrites.detail(1, session.id, 19);
  assert.equal(detail.title, 'Current bug');
  const preview = await agent.issueWrites.preview(1, session.id, draft);
  assert.equal(writes.length, 5, 'preview reads GitHub without modifying it');
  assert.deepEqual(preview.fields, {body: 'Updated evidence', addLabels: ['work, review']});
  await assert.rejects(agent.issueWrites.publish(1, session.id, {...draft, body: 'Unreviewed evidence'}, preview.revision), /changed/);
  timestamp++;
  await assert.rejects(agent.issueWrites.publish(1, session.id, draft, preview.revision), /changed/);
  const next = await agent.issueWrites.preview(1, session.id, draft);
  repositoryId = 'recreated-repo-id';
  await assert.rejects(agent.issueWrites.publish(1, session.id, draft, next.revision), /changed/);
  repositoryId = 'repo-id';
  session.projectId = 'new-project';
  await assert.rejects(agent.issueWrites.publish(1, session.id, draft, next.revision), /changed/);
  session.projectId = 'project';
  assert.equal((await agent.issueWrites.publish(1, session.id, draft, next.revision)).url, 'https://github.com/owner/repo/issues/19');
  assert.equal(writes.length, 6);
});

test('a pull request and an issue are read whole: every comment and review, bodies uncut, a part by offset and limit', async () => {
  const {pullRequestText, issueText} = await import('./namespaces/code-agent.mjs');
  const long = 'b'.repeat(30_000), comments = Array.from({length: 45}, (_, at) => ({author: {login: `p${at}`}, body: `comment ${at} ${'c'.repeat(3000)}`, createdAt: `2026-11-${String(at % 28 + 1).padStart(2, '0')}T00:00:${String(at).padStart(2, '0')}Z`}));
  const pr = {number: 7, title: 'T', url: 'https://github.com/o/r/pull/7', state: 'OPEN', author: {login: 'a'}, headRefName: 'h', baseRefName: 'main', headRefOid: 'f'.repeat(40), body: long, comments, reviews: []};
  const whole = pullRequestText(pr, []);
  assert.ok(whole.includes(long) && comments.every(comment => whole.includes(comment.body)) && whole.includes('Comments and reviews:'));
  assert.match(pullRequestText(pr, [], {offset: 40, limit: 3}), /Comments and reviews \(41 to 43 of 45; offset and limit read others\):/);
  const issue = {number: 3, title: 'I', url: 'https://github.com/o/r/issues/3', state: 'OPEN', author: {login: 'a'}, body: long, labels: [], comments};
  const read = issueText(issue);
  assert.ok(read.includes(long) && comments.every(comment => read.includes(comment.body)));
  assert.match(issueText(issue, {limit: 5}), /Comments \(1 to 5 of 45; offset and limit read others\):/);
});
