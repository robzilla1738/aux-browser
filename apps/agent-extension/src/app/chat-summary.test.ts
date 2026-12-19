import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Row} from '../chat/rows.ts';
import type {SubagentItem} from '../chat/view/subagents.ts';
import {outputFiles, sourcesOf, subagentsLine} from './chat-summary.ts';

const message = (key: string, attachments: Extract<Row, {type: 'user-message'}>['attachments']): Row => ({type: 'user-message', key, text: '', attachments, timestamp: 0, steering: undefined});

test('sources are the tabs, kept files and chats given to the chat, newest first and each once', () => {
  const rows = [
    message('u1', [
      {id: '1', type: 'tab', name: 'Trains', url: 'https://trains.example/'},
      {id: '2', type: 'file', name: 'plan.png', mimeType: 'image/png', path: './attachments/plan.png'},
      {id: '3', type: 'selection', text: 'nine o’clock'},
      {id: '4', type: 'directory', path: '/Users/someone/Code'},
      {id: '5', type: 'model', provider: 'muse', modelId: 'ember'},
    ]),
    {type: 'error', key: 'e', message: 'x'} as Row,
    message('u2', [
      {id: '6', type: 'chat', chatId: 'c5', name: 'Notes'},
      {id: '7', type: 'tab', name: 'Trains again', url: 'https://trains.example/'},
      // Not under the chat's attachments, so nothing the page can read back.
      {id: '8', type: 'file', name: 'secret.txt', mimeType: 'text/plain', path: '../secret.txt'},
    ]),
  ];
  assert.deepEqual(sourcesOf(rows).map(source => [source.kind, source.kind === 'tab' ? source.title : source.name]), [['chat', 'Notes'], ['tab', 'Trains again'], ['file', 'plan.png']]);
  assert.deepEqual(sourcesOf(rows).find(source => source.kind === 'file'), {kind: 'file', key: 'file:attachments/plan.png', name: 'plan.png', path: 'attachments/plan.png', mimeType: 'image/png'});
});

test('output files are each file of the tree, an app bundle one, with the folder it is in', () => {
  assert.deepEqual(outputFiles(['plan.md', 'trains/schedule.csv', 'Lisbon.app/Contents/Info.plist']), [
    {name: 'schedule.csv', path: 'trains/schedule.csv', folder: 'trains'},
    {name: 'Lisbon.app', path: 'Lisbon.app', folder: ''},
    {name: 'plan.md', path: 'plan.md', folder: ''},
  ]);
});

test('the sub-agents line counts those running, done and failed, leaving out a count of none', () => {
  const item = (isRunning: boolean, hasFailed: boolean) => ({isRunning, hasFailed}) as SubagentItem;
  assert.equal(subagentsLine([item(true, false), item(false, false), item(false, false), item(false, true)]), '1 running · 2 done · 1 failed');
  assert.equal(subagentsLine([item(false, false)]), '1 done');
});
