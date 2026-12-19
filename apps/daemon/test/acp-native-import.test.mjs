import assert from 'node:assert/strict';
import {chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {startTestDaemon} from './helpers.mjs';

const fixture = path.resolve(import.meta.dirname, 'provider-cli/fixtures/fake-cli.mjs');
const scratch = mkdtempSync(path.join(tmpdir(), 'aux-native-import-'));
const bin = path.join(scratch, 'bin'), executable = path.join(bin, 'opencode'), cwd = path.join(scratch, 'project');
mkdirSync(bin, {recursive: true});
mkdirSync(cwd);
writeFileSync(executable, `#!/bin/sh\nexport FAKE_CLI_MODE=native-import\nexec "${process.execPath}" "${fixture}" opencode "$@"\n`, {mode: 0o700});
chmodSync(executable, 0o700);
const server = await startTestDaemon({start: {detectAgentClis: async () => ({directories: [bin], providers: [
  {id: 'opencode', state: 'ready', path: executable, models: [{id: 'anthropic/sonnet', name: 'Sonnet'}]},
]})}});
test.after(async () => { await server.close(); rmSync(scratch, {recursive: true, force: true}); });

test('lists paged ACP sessions, continues the selected native session once, and keeps its model', async () => {
  const api = await server.running.api(), caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
  const input = {accountId: 0, providerId: 'opencode-cli', modelId: 'anthropic/sonnet', cwd};
  const first = await caller.models.providerCliNativeSessions(input);
  assert.deepEqual([first.supported, first.canReplay, first.canResume, first.sessions[0]?.sessionId, first.nextCursor],
    [true, true, true, 'native-1', 'page-2']);
  const second = await caller.models.providerCliNativeSessions({...input, cursor: first.nextCursor});
  assert.equal(second.sessions[0]?.sessionId, 'native-2');

  const chat = await caller.sessions.importNative({...input, nativeSessionId: 'native-1'});
  const again = await caller.sessions.importNative({...input, nativeSessionId: 'native-1'});
  assert.equal(again.id, chat.id);
  assert.equal(chat.title, 'First task');
  assert.equal(chat.model.provider, 'opencode-cli');
  assert.equal(chat.model.modelId, 'anthropic/sonnet');
  const messages = await caller.sessions.messages({accountId: 0, sessionId: chat.id});
  // Continued as any session is (native-sessions.ts): a "Continued from" row first, in the folder's Project.
  assert.deepEqual(messages.map(row => [row.role, row.content?.[0]?.text]), [['session-origin', undefined], ['user', 'Hello'], ['assistant', 'Hello back']]);
  assert.deepEqual([messages[0].tool, messages[0].sessionId, messages[0].mode], ['opencode', 'native-1', 'same']);
  const project = (await caller.projects.list({accountId: 0})).find(each => each.id === chat.projectId);
  assert.equal(project?.name, 'project');
  await assert.rejects(caller.sessions.importNative({...input, nativeSessionId: 'absent'}), /did not offer that saved session/);
});
