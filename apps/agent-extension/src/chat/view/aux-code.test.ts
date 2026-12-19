import assert from 'node:assert/strict';
import {test} from 'node:test';
import {agentLine, agentsOf, folderOf, statusOf, type AuxCodeAgent} from './aux-code.ts';

test('an agent’s status comes from its preview', () => {
  assert.deepEqual([undefined, {id: 'a', status: 'running'}, {id: 'a', status: 'suspended'}, {id: 'a', status: 'aborted'}, {id: 'a', status: 'interrupted'}, {id: 'a', status: 'idle', waiting: true}, {id: 'a', status: 'errored'}, {id: 'a', status: 'idle'}].map(statusOf), ['starting', 'working', 'needs-you', 'stopped', 'stopped', 'waiting', 'failed', 'done']);
});

test('its line says what it is doing or why it waits', () => {
  const agent: AuxCodeAgent = {id: 'a'};
  assert.equal(agentLine('needs-you', agent, []), 'Waiting for your answer');
  assert.equal(agentLine('needs-you', {...agent, previewText: 'Merge it?'}, []), 'Merge it?');
  assert.equal(agentLine('waiting', agent, []), 'Waiting for its background work');
  assert.equal(agentLine('stopped', agent, []), 'Stopped');
  assert.equal(agentLine('done', agent, []), 'Finished');
  assert.equal(agentLine('working', agent, []), 'Thinking');
  assert.equal(agentLine('working', agent, [{type: 'toolCall', id: '1', name: 'edit_file', arguments: {path: 'src/app.ts'}}]), 'Editing app.ts');
  assert.equal(agentLine('failed', agent, []), 'Failed');
});

test('the tab lists the agents this chat started, newest first, by folder', () => {
  const items = [{id: 'old', createdAt: '2026-11-15T09:00:00Z', trigger: {starterId: 'c1'}}, {id: 'other', createdAt: '2026-11-15T11:00:00Z', trigger: {starterId: 'c2'}}, {id: 'new', createdAt: '2026-11-15T10:00:00Z', trigger: {starterId: 'c1'}}];
  assert.deepEqual(agentsOf(items, 'c1').map(item => item.id), ['new', 'old']);
  assert.equal(folderOf('/Users/someone/Code/atlas/'), 'atlas');
});
