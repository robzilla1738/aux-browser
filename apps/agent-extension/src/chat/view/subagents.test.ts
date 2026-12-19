import assert from 'node:assert/strict';
import {test} from 'node:test';
import {cliItemOf, COLOURS, coloursOf, duration, itemForStep, itemsOf, taskOf, trackedOf} from './subagents.ts';

test('a duration shows the correct units and rounding', () => {
  assert.equal(duration(5_400), '5s');
  assert.equal(duration(64_000), '1m 4s');
  assert.equal(duration(3 * 3_600_000 + 4 * 60_000 + 9_000), '3h 4m');
  assert.equal(duration(2 * 86_400_000 + 3 * 3_600_000), '2d 3h 0m');
});

test('each sub-agent takes the first free colour from its own, and its own once all are taken', () => {
  const ids = Array.from({length: 10}, (_, index) => `chat-${index}`);
  const colours = coloursOf(ids);
  assert.equal(new Set(ids.slice(0, 8).map(id => colours.get(id))).size, 8);
  assert.ok(ids.every(id => COLOURS.includes(colours.get(id) as (typeof COLOURS)[number])));
  assert.deepEqual(coloursOf(['chat-0']), new Map([['chat-0', coloursOf(['chat-0']).get('chat-0')]]));
});

test('a tracked sub-agent is brought up to date by its preview', () => {
  const tracked = trackedOf({subagent: {subagents: {a: {sessionId: 'a', description: 'Find trains', model: {provider: 'muse', modelId: 'ember'}, isRunning: false, startedAt: 1}, b: 'junk'}}});
  const items = itemsOf(tracked, [{id: 'a', status: 'running', model: {provider: 'local', modelId: 'pine'}, updatedAt: '2026-11-15T10:00:00.000Z', previewText: 'Three trains.', latestRun: {startedAt: '2026-11-15T09:59:00.000Z'}}]);
  assert.deepEqual(items.get('a'), {sessionId: 'a', description: 'Find trains', model: {provider: 'local', modelId: 'pine'}, isRunning: true, hasFailed: false, startedAt: Date.parse('2026-11-15T09:59:00.000Z'), updatedAt: Date.parse('2026-11-15T10:00:00.000Z'), lastText: 'Three trains.'});
  assert.deepEqual(itemsOf(tracked, [{id: 'a', model: {}}]).get('a')?.model, tracked[0]?.model);
  assert.equal(itemsOf(trackedOf({subagent: {subagents: {b: {sessionId: 'b', model: {}}}}}), [{id: 'b', model: {modelId: 'unknown'}}]).get('b')?.model, undefined);
  assert.equal(itemsOf(tracked, [{id: 'a', status: 'errored'}]).get('a')?.hasFailed, true);
});

test('a coding CLI\'s own sub-agent is drawn from its step: what it reported, its model and when it ran', () => {
  const step = {kind: 'tool' as const, id: 'cli_t1', name: 'subagent', arguments: {action: 'spawn', description: 'Read package.json'}, state: 'done' as const, interactions: [],
    result: {role: 'toolResult' as const, toolCallId: 'cli_t1', toolName: 'subagent', isError: false, timestamp: 3, content: [{type: 'text' as const, text: 'It is private.'}],
      details: {cliAgent: {model: {provider: 'claude-code', modelId: 'claude-haiku-5-5'}, steps: 1, startedAt: 1, endedAt: 2, work: [{name: 'read_file', arguments: {file_path: 'package.json'}}]}}}};
  assert.deepEqual(cliItemOf(step), {sessionId: 'cli_t1', steps: 1, description: 'Read package.json', model: {provider: 'claude-code', modelId: 'claude-haiku-5-5'}, isRunning: false, work: [{name: 'read_file', arguments: {file_path: 'package.json'}}], hasFailed: false, startedAt: 1, updatedAt: 2, lastText: 'It is private.'});
  assert.equal(cliItemOf({...step, result: {...step.result, details: {taskId: 'chat-1'}}}), undefined, 'Aux\'s own sub-agent is its chat\'s');
});

test('native child activity overlays its parent record before a preview arrives', () => {
  const work = [{name: 'read_file', arguments: {path: 'package.json'}}];
  const parent = itemsOf([{sessionId: 'child', description: 'Review', latestAction: 'bash', steps: 1, work: []}], []);
  assert.equal(parent.get('child')?.latestAction, 'bash');
  const cliAgent = {native: true, taskId: 'child', startedAt: 100, latestAction: 'read_file', steps: 2, work};
  const step = {kind: 'tool' as const, id: 'spawn', name: 'subagent', arguments: {action: 'spawn'}, state: 'running' as const, interactions: [], result: undefined, cliAgent};
  assert.equal(taskOf(step), 'child');
  const item = itemForStep(step, parent)!;
  assert.equal(item.sessionId, 'child');
  assert.equal(item.description, 'Review');
  assert.equal(item.latestAction, 'read_file');
  assert.equal(item.steps, 2);
  assert.equal(item.work, work);
  assert.equal(item.isRunning, true);
  const stopped = itemForStep({...step, cliAgent: {...cliAgent, endedAt: 200, interrupted: true}}, parent)!;
  assert.equal(stopped.isRunning, false);
  assert.equal(stopped.interrupted, true);
  assert.equal(stopped.updatedAt, 200);
});
