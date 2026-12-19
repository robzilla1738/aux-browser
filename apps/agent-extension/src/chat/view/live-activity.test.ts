import assert from 'node:assert/strict';
import {test} from 'node:test';
import {activityLine} from './live-activity.ts';

const call = (id: string, name: string, args: Record<string, unknown> = {}) => ({type: 'toolCall', id, name, arguments: args});

test('a running sub-agent reads as its latest call, titled as a running step, else Thinking', () => {
  const calls = [call('1', 'read_file', {path: 'a/notes.md'}), call('2', 'websearch', {query: 'Lisbon trains'})];
  assert.equal(activityLine({isRunning: true, calls, hasFailed: false}), 'Searching “Lisbon trains”');
  assert.equal(activityLine({isRunning: true, calls: [call('3', 'bash', {title: 'Run the tests', command: 'pnpm test'})], hasFailed: false}), 'Run the tests');
  assert.equal(activityLine({isRunning: true, calls: [], hasFailed: false}), 'Thinking');
});

test('a stopped one reads Failed, else its last words on one line', () => {
  assert.equal(activityLine({isRunning: false, calls: [call('1', 'read_file')], hasFailed: true, lastText: 'x'}), 'Failed');
  assert.equal(activityLine({isRunning: false, calls: [], hasFailed: false, lastText: 'Found three trains.\n\nThe first leaves at 9.'}), 'Found three trains. The first leaves at 9.');
});
