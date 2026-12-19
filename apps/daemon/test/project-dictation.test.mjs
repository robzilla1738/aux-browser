import assert from 'node:assert/strict';
import {test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';

test('an approved phone and Mac read the same scoped project vocabulary without renaming or resetting a chat', async () => {
  const server = await startTestDaemon();
  try {
    const api = await server.running.api(), caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
    const {callProcedure} = await server.bundle.loadSync(), {daemon} = server.running;
    const {accountId, id} = {accountId: 0, id: 'project-voice'};
    const folder = await caller.projects.defaultWorkspacePath({accountId, projectId: id});
    await caller.projects.create({accountId, id, name: 'Project voice', workspacePath: folder.workspacePath});
    assert.equal((await caller.projects.get({accountId, projectId: id})).dictationVocabulary, undefined);
    const words = ['Cloudflare Workers', 'Atacama'];
    assert.deepEqual(await callProcedure(daemon, accountId, 'projects.setDictationVocabulary',
      {accountId: 100, id, words: [' Cloudflare Workers  ', 'Atacama', 'atacama']}), {words});
    assert.deepEqual((await caller.projects.get({accountId, projectId: id})).dictationVocabulary, words);
    assert.deepEqual((await caller.projects.list({accountId})).find(project => project.id === id).dictationVocabulary, words);
    await assert.rejects(caller.projects.setDictationVocabulary({accountId, id, words: ['line\nbreak']}), {code: 'BAD_REQUEST'});
    await assert.rejects(caller.projects.setDictationVocabulary({accountId, id: 'elsewhere', words}), {code: 'NOT_FOUND'});
    const hundred = Array.from({length: 100}, (_, index) => `Term${index + 1}`);
    assert.deepEqual(await callProcedure(daemon, accountId, 'projects.setDictationVocabulary', {accountId: 100, id, words: hundred}), {words: hundred});
    assert.deepEqual((await caller.projects.get({accountId, projectId: id})).dictationVocabulary, hundred);
    await assert.rejects(caller.projects.setDictationVocabulary({accountId, id, words: [...hundred, 'Term101']}), {code: 'BAD_REQUEST'});
    await caller.projects.setDictationVocabulary({accountId, id, words: []});
    assert.deepEqual((await caller.projects.get({accountId, projectId: id})).dictationVocabulary, []);
  } finally { await server.close(); }
});
