import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {startTestDaemon} from './helpers.mjs';
import {PAGE_BYTES, PAGE_ROWS, pageRows, pageText, wireBytes} from '../src/namespaces/cli-project-pages.ts';

test('replies page instead of stopping: every row and every character is reachable, each page within the CLI wire', () => {
  const rows = Array.from({length: 1234}, (_, index) => ({id: `p${index}`, name: `<Project ${index}> ${'x'.repeat(index % 300)}`}));
  const seen = [];
  for (let cursor, pages = 0; ; pages++) {
    const page = pageRows(rows, cursor);
    assert.ok(page.values.length <= PAGE_ROWS && wireBytes(JSON.stringify(page.values)) <= PAGE_BYTES);
    seen.push(...page.values);
    if (!page.nextCursor) break;
    cursor = page.nextCursor;
  }
  assert.deepEqual(seen, rows);
  // Chromium writes `<` as \u003C: a page of markup counts it so, and still fits.
  assert.equal(wireBytes(JSON.stringify('<a>\u2028')), 1 + 6 + 2 + 6 + 1);
  const text = `${'<div>é😀\n'.repeat(20_000)}end`;
  let read = '', at = 0;
  for (;;) {
    const page = pageText(text, at, PAGE_BYTES);
    assert.ok(page.bytes <= PAGE_BYTES && wireBytes(JSON.stringify(page.text)) - 2 === page.bytes);
    read += page.text;
    if (page.end === text.length) break;
    at = page.end;
  }
  assert.equal(read, text);
  assert.throws(() => pageRows(rows, 'not-ours'), {code: 'BAD_REQUEST'});
});


test('native MCP launches once and can read or stop only a task in its exact Project and Space', async () => {
  const scratch = mkdtempSync(path.join(tmpdir(), 'aux-cli-project-task-'));
  const executable = path.join(scratch, 'opencode');
  const fixture = path.resolve(import.meta.dirname, 'provider-cli/fixtures/fake-cli.mjs');
  writeFileSync(executable, `#!/bin/sh\nexec "${process.execPath}" "${fixture}" opencode "$@"\n`, {mode: 0o700});
  // No browser connects here: a command for the task's profile fails once the bridge's wait for its connection is over,
  // which is short for this daemon (8 s in the product).
  const server = await startTestDaemon({start: {bridgeConnectTimeoutMs: 50, detectAgentClis: async () => ({directories: [scratch], providers: [
    {id: 'opencode', state: 'ready', path: executable, models: [{id: 'anthropic/sonnet', name: 'Sonnet'}]},
  ]})}});
  try {
    const api = await server.running.api(), createCaller = api.core.createCallerFactory(api.router);
    const caller = createCaller({clientKind: 'chromium'});
    const extension = createCaller({clientKind: 'agent-manager-extension'});
    const daemon = server.running.daemon, {state} = await server.bundle.loadOrm();
    daemon.data.accounts.ensureProfileAccount({profileId: 'Default', profileIndex: 0, profilePath: '/Profiles/Default'});
    daemon.data.stateDb(0).insert(state.ProjectTable).values([
      {id: 'one', name: 'One', workspacePath: server.home},
      {id: 'two', name: 'Two', workspacePath: server.home},
      {id: 'archived', name: 'Archived', workspacePath: server.home, archivedAt: new Date()},
      // SSH Projects: a Project keyed on a host that isn't saved; its folder here is never looked at.
      {id: 'far', name: 'Far', workspacePath: `ssh://gone${server.home}`},
    ]).run();
    const scope = {accountId: 0, profileId: 'Default', spaceId: 'space-one', windowId: 4};
    assert.deepEqual((await caller.cli.projectTaskProjects(scope)).projects.map(({id}) => id).sort(), ['far', 'one', 'two']);
    await assert.rejects(caller.cli.projectTaskLaunch({...scope, projectId: 'far', prompt: 'Anything.'}), {code: 'PRECONDITION_FAILED', message: /SSH host isn’t saved/});
    await assert.rejects(extension.cli.projectTaskProjects(scope), {code: 'FORBIDDEN'});
    await assert.rejects(caller.cli.projectTaskProjects({...scope, profileId: 'Other'}), {code: 'FORBIDDEN'});
    const project = {...scope, projectId: 'one'}, model = {provider: 'opencode-cli', modelId: 'anthropic/sonnet'};
    assert.ok((await caller.cli.projectTaskModels(project)).models.some(row => row.provider === model.provider && row.modelId === model.modelId));
    const launch = {...project, model, requestId: randomUUID(), requestedAt: new Date().toISOString(), prompt: 'Summarize the fixture.'};
    const [first, repeated] = await Promise.all([caller.cli.projectTaskLaunch(launch), caller.cli.projectTaskLaunch(launch)]);
    assert.equal(first.sessionId, repeated.sessionId);
    assert.equal((await caller.cli.projectTaskLaunch({...launch, windowId: 10})).sessionId, first.sessionId);
    await assert.rejects(caller.cli.projectTaskLaunch({...launch, projectId: 'two'}), {code: 'CONFLICT'});
    const task = {...project, sessionId: first.sessionId};
    await assert.rejects(caller.cli.projectTaskRead({...task, spaceId: 'space-two'}), {code: 'NOT_FOUND'});
    await assert.rejects(caller.cli.projectTaskStop({...task, projectId: 'two'}), {code: 'NOT_FOUND'});
    const stored = await caller.sessions.get({accountId: 0, sessionId: first.sessionId});
    assert.deepEqual(stored.browserBinding, {profileId: 'Default', spaceId: 'space-one', windowId: 4, browserMode: 'default'});
    assert.equal(stored.permissionMode, 'guard');
    assert.equal(stored.harnessId, 'coder');
    assert.equal(stored.cwd, server.home);
    assert.equal((await caller.cli.projectTaskRead(task)).sessionId, first.sessionId);
    await caller.cli.projectTaskStop(task);
    await daemon.lifecycle.waitForIdle(0, first.sessionId);
    // With the Space in no window, and no request id or time of the caller's: Aux makes them, and gives them back so a
    // retry is the same launch, a retry with the id alone too. The chat works headless until a call brings a window.
    const {windowId: _closed, ...headless} = project;
    const made = await caller.cli.projectTaskLaunch({...headless, model, prompt: 'Summarize the fixture again.'});
    assert.match(made.requestId, /^[0-9a-f-]{36}$/);
    assert.ok(!Number.isNaN(Date.parse(made.requestedAt)));
    assert.notEqual(made.sessionId, first.sessionId);
    assert.equal((await caller.cli.projectTaskLaunch({...headless, model, prompt: 'Summarize the fixture again.', requestId: made.requestId})).sessionId, made.sessionId);
    assert.deepEqual((await caller.sessions.get({accountId: 0, sessionId: made.sessionId})).browserBinding, {profileId: 'Default', spaceId: 'space-one', browserMode: 'default'});
    const read = await caller.cli.projectTaskRead({...project, windowId: 7, sessionId: made.sessionId});
    assert.equal(read.sessionId, made.sessionId);
    assert.equal((await caller.sessions.get({accountId: 0, sessionId: made.sessionId})).browserBinding.windowId, 7);
    await caller.cli.projectTaskStop({...headless, sessionId: made.sessionId});
    await daemon.lifecycle.waitForIdle(0, made.sessionId);
  } finally {
    await server.close();
    rmSync(scratch, {recursive: true, force: true});
  }
});
