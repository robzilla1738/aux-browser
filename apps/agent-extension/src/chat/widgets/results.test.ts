import assert from 'node:assert/strict';
import {setImmediate} from 'node:timers/promises';
import {test} from 'node:test';
import type {Daemon} from '../../platform/daemon.ts';
import type {Message} from '../messages.ts';
import {buildRows} from '../rows.ts';
import {findMatches, foldOf, turnsOf} from '../view/turns.ts';
import {previewStore} from './preview-store.ts';

test('one current widget survives a folded turn containing a create, refresh, and failed edit', () => {
  const messages: Message[] = [{role: 'user', content: 'Make a widget', timestamp: 1}];
  for (const [index, action] of ['create', 'refresh', 'update'].entries()) {
    const id = String(index);
    messages.push(
      {role: 'assistant', timestamp: index * 2 + 2, stopReason: 'toolUse', content: [{type: 'toolCall', id, name: 'widget', arguments: {action}}]},
      {role: 'toolResult', timestamp: index * 2 + 3, toolCallId: id, toolName: 'widget', content: [], outputOmitted: true, isError: action === 'update',
        details: {kind: 'widget', widgetId: 'w1', title: 'Time in Chicago'}},
    );
  }
  messages.push({role: 'assistant', timestamp: 8, stopReason: 'stop', content: [{type: 'text', text: 'Saved.'}]});
  const turns = turnsOf(buildRows(messages, {isStreaming: false, isLatest: true}));
  const fold = foldOf(turns[0]!);
  assert.ok(fold);
  const widgets = fold.folded.flatMap(row => row.type === 'assistant-activity' ? row.widgets ?? [] : []);
  assert.deepEqual(widgets, [{id: 'w1', title: 'Time in Chicago'}]);
  assert.ok(findMatches(turns, 'Time in Chicago', text => text).matches.length);
});

test('widget cards share reads and discard a late reply from the previous account', async () => {
  let accountId = 1;
  let change: (() => void) | undefined;
  const loads: ((result: unknown) => void)[] = [];
  const daemon = {
    binding: async () => ({accountId}),
    query: () => new Promise(resolve => loads.push(resolve)),
    onBindingChanged(callback: () => void) { change = callback; return () => {change = undefined;}; },
  } as unknown as Daemon;
  const store = previewStore(daemon);
  const first = store.subscribe(() => {});
  const second = previewStore(daemon).subscribe(() => {});
  await setImmediate();
  assert.equal(loads.length, 1);
  accountId++;
  change?.();
  await setImmediate();
  loads[1]!({enabled: true, widgets: []});
  await setImmediate();
  loads[0]!({enabled: false, widgets: []});
  await setImmediate();
  assert.equal(store.read().library?.enabled, true);
  first();
  assert.ok(change);
  second();
  assert.equal(change, undefined);
  assert.equal(store.read().library, undefined);
});

test('deferred tool batches keep only genuine successful widget receipts', () => {
  const details = {kind: 'widget', widgetId: 'w', title: 'Inbox'};
  const messages: Message[] = [
    {role: 'assistant', timestamp: 1, stopReason: 'toolUse', content: [{type: 'toolCall', id: 'call', name: 'tool_call', arguments: {}}]},
    {role: 'toolResult', timestamp: 2, toolCallId: 'call', toolName: 'tool_call', content: [], isError: false,
      details: {results: [{name: 'widget', details}, {name: 'widget', details: {...details, widgetId: 'bad'}, isError: true},
        {name: 'mcp__other__widget', details: {...details, widgetId: 'other'}}]}},
  ];
  const rows = buildRows(messages, {isStreaming: false, isLatest: true});
  assert.deepEqual(rows.flatMap(row => row.type === 'assistant-activity' ? row.widgets ?? [] : []), [{id: 'w', title: 'Inbox'}]);
});
