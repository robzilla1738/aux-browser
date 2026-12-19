import assert from 'node:assert/strict';
import {test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';

test('Project defaults and allowed providers apply to new chats and their inherited Project', async () => {
  const server = await startTestDaemon();
  try {
    const api = await server.running.api(), caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
    const {accountId, id} = {accountId: 0, id: 'project-models'};
    const folder = await caller.projects.defaultWorkspacePath({accountId, projectId: id});
    await caller.projects.create({accountId, id, name: 'Project models', workspacePath: folder.workspacePath});
    const preferred = {provider: 'openai-codex', modelId: 'gpt-5'};
    const alternate = {provider: 'claude-code', modelId: 'sonnet', thinkingLevel: 'off', fastMode: false};
    const policy = {preferred, allowedProviders: []};
    await caller.projects.setModelPolicy({accountId, id, policy});
    assert.deepEqual((await caller.projects.get({accountId, projectId: id})).modelPolicy, policy);
    const chat = await caller.sessions.create({accountId, projectId: id});
    assert.equal((await caller.sessions.get({accountId, sessionId: chat.id})).model.provider, preferred.provider);
    const other = await caller.sessions.create({accountId, projectId: id, model: alternate});
    assert.equal((await caller.sessions.get({accountId, sessionId: other.id})).model.provider, alternate.provider);
    await caller.projects.setModelPolicy({accountId, id, policy: {...policy, allowedProviders: [preferred.provider]}});
    const denied = {code: 'PRECONDITION_FAILED', message: 'Choose a provider allowed in this Project.'};
    await assert.rejects(caller.sessions.create({accountId, projectId: id, model: alternate}), denied);
    await assert.rejects(caller.sessions.create({accountId, parentId: chat.id, model: alternate}), denied);
    await assert.rejects(caller.sessions.update({accountId, sessionId: chat.id, model: alternate}), denied);
    await assert.rejects(caller.sessions.queue({accountId, sessionId: other.id, prompt: 'Should stay local'}), denied);
    await assert.rejects(caller.projects.setModelPolicy({accountId, id, policy: {...policy, allowedProviders: [alternate.provider]}}), {code: 'BAD_REQUEST'});
    await caller.projects.setModelPolicy({accountId, id, policy});
    assert.ok((await caller.sessions.create({accountId, projectId: id, model: alternate})).id);
  } finally { await server.close(); }
});
