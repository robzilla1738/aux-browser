import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, realpathSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {startTestDaemon} from './helpers.mjs';

test('aux code makes a coding chat in the folder\'s Project, and only the browser over loopback gets a terminal token', async () => {
  const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), 'aux-cli-code-')));
  const repository = path.join(scratch, 'shop'), inner = path.join(repository, 'web');
  mkdirSync(inner, {recursive: true});
  execFileSync('git', ['init', '-q', repository]);
  const server = await startTestDaemon({start: {bridgeConnectTimeoutMs: 50}});
  try {
    const api = await server.running.api(), createCaller = api.core.createCallerFactory(api.router);
    const caller = createCaller({clientKind: 'chromium'});
    server.running.daemon.data.accounts.ensureProfileAccount({profileId: 'Default', profileIndex: 0, profilePath: '/Profiles/Default'});

    const first = await caller.cli.code({accountId: 0, folder: inner, here: true});
    assert.equal(first.opened, false);
    assert.equal(first.cwd, inner);
    assert.deepEqual(first.project, {id: first.projectId, name: 'shop', created: true});
    assert.match(first.url, new RegExp(`main\\.html#/u/0/tasks/${first.chatId}$`));
    assert.equal(first.link, `aux://chat/${first.chatId}`);
    const again = await caller.cli.code({accountId: 0, folder: repository, here: true});
    assert.equal(again.projectId, first.projectId);
    assert.equal(again.project.created, false);
    assert.notEqual(again.chatId, first.chatId);
    await assert.rejects(caller.cli.code({accountId: 0, folder: path.join(scratch, 'missing'), here: true}), {code: 'NOT_FOUND'});
    await assert.rejects(caller.cli.code({accountId: 0, folder: 'relative', here: true}), {code: 'BAD_REQUEST'});

    // In process (as a phone's calls run) there is no request: refused.
    await assert.rejects(caller.cli.terminalSession({accountId: 0}), {code: 'FORBIDDEN'});
    const post = async clientKind => server.ask('POST', '/trpc/cli.terminalSession', {body: {accountId: 0},
      headers: {authorization: `AuxDaemonSessionToken ${await server.token(clientKind)}`, 'content-type': 'application/json'}});
    assert.equal((await post('agent-manager-extension')).status, 403);
    assert.equal((await post('cli')).status, 403);
    const granted = await post('chromium');
    assert.equal(granted.status, 200);
    const {token, expiresInSeconds, port} = granted.body.result.data;
    assert.equal(expiresInSeconds, 3600);
    assert.equal(port, server.running.daemon.port);
    const read = await server.ask('GET', `/trpc/cli.threadStatus?input=${encodeURIComponent(JSON.stringify({accountId: 0, sessionId: first.chatId}))}`,
      {headers: {authorization: `AuxDaemonSessionToken ${token}`}});
    assert.equal(read.status, 200);
    assert.equal(read.body.result.data.sessionId, first.chatId);
  } finally {
    await server.close();
    rmSync(scratch, {recursive: true, force: true});
  }
});

test('with several data groups, aux code and open act in the one the native aux names, else the main one', async () => {
  const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), 'aux-cli-code-groups-')));
  const server = await startTestDaemon({start: {bridgeConnectTimeoutMs: 50}});
  try {
    const {daemon} = server.running, opened = [];
    daemon.data.accounts.ensureProfileAccount({profileId: 'main-group', profileIndex: 0, profilePath: '/Profiles/Default'});
    daemon.data.accounts.ensureProfileAccount({profileId: 'work-group', profileIndex: 1, profilePath: '/Profiles/Profile 1'});
    // Neither group's extension answers for a window, so each chat opens through its group's own window.
    daemon.bridge.listConnectedProfiles = () => [];
    daemon.bridge.runCommand = async (command, route) => {
      if (command.method === 'Aux.openProfileUrl') return void opened.push(route.profileId);
      throw new Error('Chrome extension not connected to this browser profile');
    };
    const api = await server.running.api(), caller = api.core.createCallerFactory(api.router)({clientKind: 'chromium'});
    const made = await caller.cli.code({accountId: 0, folder: scratch, profileId: 'work-group'});
    assert.equal(made.opened, true);
    await caller.cli.open({accountId: 0, chatId: made.chatId});
    await caller.cli.open({accountId: 0, chatId: made.chatId, profileId: 'work-group'});
    assert.deepEqual(opened, ['work-group', 'main-group', 'work-group']);
  } finally {
    await server.close();
    rmSync(scratch, {recursive: true, force: true});
  }
});
