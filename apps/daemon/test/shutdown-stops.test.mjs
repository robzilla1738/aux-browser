// Shutdown's stops with work in them: a chat's running shell command is killed by `commands`, the
// agent server drains (`background`) so no chat loads after, and every stop settles before the transports close.
import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {REPO, startTestDaemon} from './helpers.mjs';

const cases = await import('./sample-model.mjs');

test('a chat\'s shell command is killed, the agent server drains, and every stop settles before the transports', async () => {
  const server = await startTestDaemon();
  writeFileSync(path.join(server.home, 'control/u/0/models.json'), JSON.stringify(cases.SESSION_MODELS_JSON));
  const {createChat, toolsOf} = server.running.daemon.agentTools;
  const chat = await createChat(0, {title: 'Shutdown', model: {...cases.SESSION_MODEL, thinkingLevel: 'off', fastMode: false}, permissionMode: 'full-access'});
  const {bash} = await toolsOf(0, chat.id);
  const started = Date.now(), command = bash.execute('call-sleep', {title: 'Wait', command: 'sleep 30'}, new AbortController().signal).catch(error => ({error}));
  await new Promise(resolve => setTimeout(resolve, 300));
  await server.running.daemon.shutdown('test');
  await command;
  assert.ok(Date.now() - started < 10_000, 'the command was killed, not waited out');
  const labels = server.stages.map(line => /^\[Aux shutdown stage\] (\S+)/.exec(line)?.[1]).filter(Boolean);
  for (const stop of ['commands', 'background', 'productivity', 'refresh']) assert.ok(labels.indexOf(`${stop}.settled`) < labels.indexOf('transports.settled'), `${stop} settles before the transports`);
  assert.ok(labels.includes('daemon.exit'));
  await assert.rejects(server.running.daemon.agentTools.toolsOf(0, 'another-chat'), /AUX_AGENT_ADMISSION_CLOSED|not found|Session/);
  await server.close();
});

test('the productivity stop aborts a request still waiting on its model, and settles', async () => {
  const server = await startTestDaemon(), api = await server.running.api();
  const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: 'chromium'});
  writeFileSync(path.join(server.home, 'control/u/0/models.json'), JSON.stringify(cases.SESSION_MODELS_JSON));
  server.running.daemon.data.accounts.ensureProfileAccount({profileId: 'naming-profile', boundAccountId: 0});
  await caller.settings.set({accountId: 0, key: 'defaultModel', value: {...cases.SESSION_MODEL, thinkingLevel: 'off', fastMode: false}});
  const realFetch = globalThis.fetch;
  let asked = false;
  // The model never answers; only an abort ends the request.
  globalThis.fetch = (_url, options = {}) => new Promise((_resolve, reject) => {
    asked = true;
    options.signal?.addEventListener('abort', () => reject(options.signal.reason ?? new Error('aborted')), {once: true});
  });
  try {
    const started = Date.now(), naming = caller.models.downloadNameProposal({accountId: 0, requestId: '6f1d2c3b-1111-4a2b-8c3d-000000000009', profileId: 'naming-profile',
      filename: 'IMG_0002.pdf', mime: 'application/pdf', sourceHost: 'seeds.example.com'}).then(() => undefined, error => error);
    for (const deadline = Date.now() + 5000; !asked && Date.now() < deadline;) await new Promise(resolve => setTimeout(resolve, 20));
    assert.ok(asked, 'the request reached its model');
    await server.running.daemon.shutdown('test');
    assert.ok(await naming instanceof Error, 'the request was aborted');
    assert.ok(Date.now() - started < 10_000, 'aborted, not waited out');
    const labels = server.stages.map(line => /^\[Aux shutdown stage\] (\S+)/.exec(line)?.[1]).filter(Boolean);
    assert.ok(labels.includes('productivity.settled'));
  } finally {
    globalThis.fetch = realFetch;
    await server.close();
  }
});
