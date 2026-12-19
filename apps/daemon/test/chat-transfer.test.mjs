// A chat as a file: Aux's JSON export imports back as the same chat, with its
// messages, tool calls and title, once however often it is dropped; Markdown reads as the conversation; a file that
// isn't Aux's, or is a newer Aux's, is refused with what to do.
import assert from 'node:assert/strict';
import {after, test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';

const server = await startTestDaemon();
after(() => server.close());
const api = await server.running.api();
const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});

const MODEL = {provider: 'anthropic', modelId: 'claude-sonnet-4-5', thinkingLevel: 'off', fastMode: false};
const at = Date.parse('2026-12-09T15:00:00Z');
const MESSAGES = [
  {role: 'user', content: [{type: 'text', text: 'List the files'}], timestamp: at},
  {role: 'assistant', content: [{type: 'text', text: 'Looking.'}, {type: 'toolCall', id: 'call-1', name: 'bash', arguments: {command: 'ls ```'}}],
    provider: 'anthropic', model: 'claude-sonnet-4-5', stopReason: 'toolUse', timestamp: at + 1},
  {role: 'toolResult', toolCallId: 'call-1', toolName: 'bash', content: [{type: 'text', text: 'a.txt\nb.txt'}], isError: false, timestamp: at + 2},
  {role: 'assistant', content: [{type: 'text', text: 'Two files: a.txt and b.txt.'}], provider: 'anthropic', model: 'claude-sonnet-4-5', stopReason: 'stop', timestamp: at + 3},
];
const exported = (messages = MESSAGES, chat = {}) => JSON.stringify({kind: 'aux.chat', version: 1, exportedAt: new Date(at + 10).toISOString(),
  chat: {id: 'source-chat', title: 'Files in the folder', createdAt: new Date(at).toISOString(), model: MODEL, ...chat}, messages});

test('an exported chat imports back once, with its messages, tool calls, title and model, and exports the same again', async () => {
  const first = await caller.chats.import({accountId: 0, text: exported()});
  assert.equal(first.created, true);
  assert.deepEqual([first.session.title, first.session.model.modelId], ['Files in the folder', 'claude-sonnet-4-5']);
  const again = await caller.chats.import({accountId: 0, text: exported()});
  assert.deepEqual([again.created, again.session.id], [false, first.session.id], 'the same file is the same chat');

  const json = await caller.chats.export({accountId: 0, sessionId: first.session.id, format: 'json'});
  assert.deepEqual([json.fileName, json.mimeType], ['Files-in-the-folder.json', 'application/json']);
  const read = JSON.parse(json.text);
  assert.deepEqual([read.kind, read.version, read.chat.title], ['aux.chat', 1, 'Files in the folder']);
  assert.deepEqual(read.messages, MESSAGES, 'every message and tool call round-trips');

  // The imported chat's own export, imported, lands on a chat of its own (it came from another chat), and that one is
  // stable too.
  const twice = await caller.chats.import({accountId: 0, text: json.text});
  assert.notEqual(twice.session.id, first.session.id);
  assert.equal((await caller.chats.import({accountId: 0, text: json.text})).session.id, twice.session.id);

  const markdown = await caller.chats.export({accountId: 0, sessionId: first.session.id, format: 'markdown'});
  assert.equal(markdown.fileName, 'Files-in-the-folder.md');
  assert.match(markdown.text, /^# Files in the folder\n/);
  assert.match(markdown.text, /## You\n\nList the files/);
  assert.match(markdown.text, /\*\*Tool: bash\*\*\n\n````json\n\{\n {2}"command": "ls ```"\n\}\n````/, 'a fence longer than the backticks inside');
  assert.match(markdown.text, /Result:\n\n```\na\.txt\nb\.txt\n```/);
  assert.match(markdown.text, /Two files: a\.txt and b\.txt\./);
});

test('a file that isn’t Aux’s chat, or is a newer Aux’s, is refused with what to do', async () => {
  await assert.rejects(caller.chats.import({accountId: 0, text: 'not json'}), /isn’t a chat exported from Aux/);
  await assert.rejects(caller.chats.import({accountId: 0, text: JSON.stringify({kind: 'other'})}), /isn’t a chat exported from Aux/);
  await assert.rejects(caller.chats.import({accountId: 0, text: exported().replace('"version":1', '"version":2')}), /newer Aux/);
  await assert.rejects(caller.chats.import({accountId: 0, text: JSON.stringify({kind: 'aux.chat', version: 1, chat: {}})}), /damaged/);
});

test('run bookkeeping stays behind and attachments travel by name', async () => {
  const messages = [{role: 'turn-lifecycle', event: 'started', turnId: 't1', timestamp: at},
    {role: 'user', content: [{type: 'text', text: 'See this'}], attachments: [{id: 'f1', type: 'file', name: 'notes.txt', path: '/gone/notes.txt'}], timestamp: at + 1}];
  const {session} = await caller.chats.import({accountId: 0, text: exported(messages, {id: 'with-attachment'})});
  const read = JSON.parse((await caller.chats.export({accountId: 0, sessionId: session.id, format: 'json'})).text);
  assert.deepEqual(read.messages, [{role: 'user', content: [{type: 'text', text: 'See this'}], attachmentNames: ['notes.txt'], timestamp: at + 1}]);
});

test('Undo steps back a turn at a time with nothing deleted, and Redo walks forward', async () => {
  const turn = (text, offset) => [{role: 'user', content: [{type: 'text', text}], timestamp: at + offset},
    {role: 'assistant', content: [{type: 'text', text: `Done: ${text}`}], provider: 'anthropic', model: 'claude-sonnet-4-5', stopReason: 'stop', timestamp: at + offset + 1}];
  const {session} = await caller.chats.import({accountId: 0, text: exported([...turn('one', 0), ...turn('two', 10)], {id: 'undo-source'})});
  const scope = {accountId: 0, sessionId: session.id};
  const rows = await caller.sessions.messageRows(scope);
  const users = rows.filter(row => row.role === 'user').map(row => row.id);
  const undone = await caller.chats.rewind({...scope, messageId: users[1], files: true});
  assert.deepEqual([undone.draft[0].text, undone.rewind.steps, undone.rewind.turns, undone.rewind.files], ['two', 1, 1, true]);
  const further = await caller.chats.rewind({...scope, messageId: users[0]});
  assert.deepEqual([further.rewind.messageId, further.rewind.steps, further.rewind.turns, further.rewind.files], [users[0], 2, 2, false]);
  assert.deepEqual((await caller.sessions.messages(scope)).length, 0, 'both turns are hidden');
  assert.deepEqual((await caller.chats.undoRewind(scope)).rewind.messageId, users[1], 'Redo walks forward one turn');
  assert.deepEqual((await caller.sessions.messages(scope)).map(message => message.content[0].text), ['one', 'Done: one']);
  assert.equal((await caller.chats.undoRewind(scope)).rewind, null);
  assert.equal((await caller.sessions.messages(scope)).length, 4, 'every message is back');
});
