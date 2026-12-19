// A turn's checkpoint on Aux's daemon (code.md: This turn, Restore): recorded before the turn's first tool call, on a daemon
// where no page has asked `code` for anything yet, and still the turn's after a subagent's finished notice woke a follow-up
// run. Build 642 had neither: the code module loads with its first procedure call, so a first turn sent before the Code
// card's first read had no checkpoint (Changes read "Uncommitted", with no Restore).
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {REPO, startTestDaemon} from './helpers.mjs';

const cases = await import('./sample-model.mjs');
const server = await startTestDaemon(), api = await server.running.api();
// A finished subagent's notice waits 20 ms for others finishing with it (1 s in the product).
server.running.daemon.subagentNoticeBatchMs = 20;
const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: 'chromium'});
writeFileSync(path.join(server.home, 'control/u/0/models.json'), JSON.stringify(cases.SESSION_MODELS_JSON));
const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'aux-turn-checkpoint-')));
after(async () => {
  await server.close();
  rmSync(root, {recursive: true, force: true});
});

/** The fixture model: each request answers the next scripted step at once, a tool call or text. */
function scriptedModel(steps) {
  let turn = 0;
  const chunk = (delta, finish = null) => `data: ${JSON.stringify({id: 'c', object: 'chat.completion.chunk', created: 1, model: 'fixture-model', choices: [{index: 0, delta, finish_reason: finish}]})}\n\n`;
  return async url => {
    if (String(url) !== 'http://fixture.invalid/v1/chat/completions') return Promise.reject(new Error('network request refused'));
    const step = steps[turn++];
    const events = step?.tool
      ? [chunk({role: 'assistant', tool_calls: [{index: 0, id: `call_${turn}`, type: 'function', function: {name: step.tool, arguments: JSON.stringify(step.args)}}]}), chunk({}, 'tool_calls')]
      : [chunk({role: 'assistant', content: step?.text ?? 'Done.'}), chunk({}, 'stop')];
    return new Response([...events, 'data: [DONE]\n\n'].join(''), {status: 200, headers: {'content-type': 'text/event-stream'}});
  };
}

test('a first turn sent before anything asked the code module has its checkpoint; Restore undoes it after a subagent’s notice woke a follow-up', async () => {
  const git = (...args) => execFileSync('git', args, {cwd: root, env: {...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@t'}}).toString();
  git('init', '-q', '-b', 'main');
  writeFileSync(path.join(root, 'a.txt'), 'one\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'first');
  await caller.projects.create({accountId: 0, id: 'repo', name: 'Repo', workspacePath: root});
  assert.ok(!server.bundle.lazyLoads().some(load => load.name === 'namespace:code'), 'nothing has loaded the code module');
  const realFetch = globalThis.fetch;
  // The model answers at once, so the edit follows the message as fast as it can: the checkpoint still comes first.
  globalThis.fetch = scriptedModel([
    {tool: 'edit_file', args: {path: path.join(root, 'a.txt'), edits: [{oldText: 'one', newText: 'one\nedit'}]}},
    {tool: 'subagent', args: {action: 'spawn', description: 'Reply with ok', prompt: 'Reply with ok.', run_in_background: true}},
    {text: 'ok'}, {text: 'Appended, and the subagent said ok.'}, {text: 'Nothing more to do.'}]);
  let id;
  try {
    const chat = await caller.sessions.createAndPrompt({accountId: 0, title: 'Turn', projectId: 'repo', permissionMode: 'full-access', model: {...cases.SESSION_MODEL, thinkingLevel: 'off', fastMode: false},
      message: {role: 'user', content: [{type: 'text', text: 'Append a line and ask a subagent.'}], timestamp: Date.now()}});
    id = chat.session?.id ?? chat.id;
    // The subagent's notice wakes the chat for a follow-up run once the first has ended.
    const rows = async () => (await server.running.daemon.lifecycle.sessions.listAllMessageRows(0, id)).map(row => ({id: row.id, ...row.msg}));
    for (const deadline = Date.now() + 10_000; Date.now() < deadline;) {
      await server.running.daemon.lifecycle.waitForIdle(0, id);
      const all = await rows(), notice = all.findIndex(row => row.role === 'system-message' && row.kind === 'subagent_done');
      if (notice >= 0 && all.slice(notice).some(row => row.role === 'assistant') && all.at(-1).role === 'turn-lifecycle' && all.at(-1).event === 'finished') break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    const all = await rows(), person = all.find(row => row.role === 'user');
    assert.ok(all.some(row => row.role === 'system-message' && row.kind === 'subagent_done'), 'the notice arrived');
    assert.equal(readFileSync(path.join(root, 'a.txt'), 'utf8'), 'one\nedit\n');
    const status = await caller.code.status({accountId: 0, sessionId: id});
    assert.equal(status.checkpoint?.messageId, person.id, 'the turn’s checkpoint is the person’s message’s');
    const changes = await caller.code.changes({accountId: 0, sessionId: id});
    assert.deepEqual([changes.since, changes.files.map(file => [file.path, file.added])], ['turn', [['a.txt', 1]]]);
    assert.deepEqual(await caller.code.restore({accountId: 0, sessionId: id}), {restored: true, removed: 0});
    assert.equal(readFileSync(path.join(root, 'a.txt'), 'utf8'), 'one\n');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('New branch moves a loaded chat’s next tool call to its linked worktree', async () => {
  const workspace = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'aux-loaded-worktree-')));
  const git = (...args) => execFileSync('git', ['-C', workspace, '-c', 'user.name=Aux Test', '-c', 'user.email=aux@example.test',
    '-c', 'core.hooksPath=/dev/null', ...args], {encoding: 'utf8'}).trim();
  git('init', '-qb', 'main');
  writeFileSync(path.join(workspace, 'probe.txt'), 'in the original checkout\n');
  git('add', '--', 'probe.txt');
  git('commit', '-qm', 'First commit');
  const accountId = 0, projectId = 'loaded-worktree', realFetch = globalThis.fetch;
  await caller.projects.create({accountId, id: projectId, name: 'Loaded worktree', workspacePath: workspace});
  globalThis.fetch = scriptedModel([
    {text: 'Ready.'},
    {tool: 'read_file', args: {path: 'probe.txt'}},
    {text: 'Read the worktree.'},
  ]);
  const prompt = text => ({role: 'user', content: [{type: 'text', text}], timestamp: Date.now()});
  try {
    const created = await caller.sessions.createAndPrompt({accountId, projectId, title: 'Loaded chat', permissionMode: 'full-access',
      model: {...cases.SESSION_MODEL, thinkingLevel: 'off', fastMode: false}, message: prompt('Check in.')});
    const sessionId = created.session?.id ?? created.id, context = {accountId, sessionId};
    await server.running.daemon.lifecycle.waitForIdle(accountId, sessionId);

    await caller.code.branch({...context, name: 'aux/loaded-chat', setup: false});
    const moved = await caller.sessions.get(context), target = path.join(workspace, '.git', 'aux-worktrees', sessionId);
    assert.equal(moved.cwd, target);
    assert.equal((await caller.code.status(context)).branch, 'aux/loaded-chat');
    writeFileSync(path.join(target, 'probe.txt'), 'in the linked worktree\n');
    await caller.sessions.queue({...context, prompt: 'Read probe.txt.'});
    await server.running.daemon.lifecycle.waitForIdle(accountId, sessionId);
    const transcript = await server.running.daemon.lifecycle.sessions.listAllMessageRows(accountId, sessionId);
    const read = transcript.map(row => row.msg).find(row => row.role === 'toolResult' && row.toolName === 'read_file');
    assert.ok(read && !read.isError, JSON.stringify(read));
    assert.match(JSON.stringify(read.content), /in the linked worktree/);
    assert.equal(readFileSync(path.join(workspace, 'probe.txt'), 'utf8'), 'in the original checkout\n');
  } finally {
    globalThis.fetch = realFetch;
    rmSync(workspace, {recursive: true, force: true, maxRetries: 5, retryDelay: 50});
  }
});
