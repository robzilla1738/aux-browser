import assert from 'node:assert/strict';
import {test} from 'node:test';
import {chatReferences} from '../src/engine/chat-references.ts';
import {AUX_CONVERSION} from '../src/prompts/conversion.ts';

const user = text => ({role: 'user', content: text});
const said = text => ({role: 'assistant', content: [{type: 'text', text}]});
const reference = chatId => ({role: 'user-message-metadata', attachments: [{type: 'chat', chatId, name: 'Trip'}]});

function fixture() {
  const chats = {
    main: {id: 'main', title: 'Main', space: 'a'},
    trip: {id: 'trip', title: 'Trip', space: 'a'},
    fork: {id: 'fork', title: 'Main', space: 'a'},
    away: {id: 'away', title: 'Elsewhere', space: 'b'},
    secret: {id: 'secret', title: 'Secret', space: 'a', incognito: true},
  };
  const rows = {
    main: [reference('trip'), user('what did we find?'), reference('away'), reference('secret'), reference('fork')],
    trip: [user('find trains'), said('The 9:05 to Porto.')],
    fork: [user('first'), said('shared answer'), {role: 'session-branch', parentSession: {id: 'main'}}, user('try another way'), said('found it')],
    away: [user('x')], secret: [user('y')],
  };
  const store = {
    get: (_account, id) => chats[id],
    listPreviewItems: () => Object.values(chats),
    listAllMessageRows: async (_account, id) => (rows[id] ?? []).map((msg, index) => ({id: String(index), msg})),
  };
  return chatReferences(store, async (_account, chat) => ({prefix: chat.space ?? 'a'}));
}

test('@ lists the other chats of the same Space, none incognito, and nothing for an incognito chat', async () => {
  const references = fixture();
  assert.deepEqual((await references.list(1, {id: 'main', space: 'a'})).map(chat => chat.id), ['trip', 'fork']);
  assert.deepEqual(await references.list(1, {id: 'secret', space: 'a', incognito: true}), []);
});

test('read_chat reads a chat referenced here; one not referenced, in another Space or incognito is refused', async () => {
  const references = fixture();
  assert.match(await references.read(1, 'main', {chat: 'trip'}), /^Chat "Trip": 2 messages\.\n\n\[1\] User: find trains\n\n\[2\] Assistant: The 9:05 to Porto\.$/);
  await assert.rejects(references.read(1, 'trip', {chat: 'main'}), /has not referenced/);
  await assert.rejects(references.read(1, 'main', {chat: 'away'}), /another Space/);
  await assert.rejects(references.read(1, 'main', {chat: 'secret'}), /incognito/);
});

test('a fork of the reading chat is read from where it went its own way', async () => {
  const read = await fixture().read(1, 'main', {chat: 'fork'});
  assert.match(read, /messages 1 to 2 are this chat's own history; its own work starts at 3\./);
  assert.doesNotMatch(read, /shared answer/);
  assert.match(read, /\[3\] User: try another way\n\n\[4\] Assistant: found it$/);
});

test('the message says how to use a referenced chat and a mentioned model', () => {
  const note = AUX_CONVERSION.attachmentNote([{type: 'chat', chatId: 'trip', name: 'Trip'}, {type: 'model', provider: 'openai-codex', modelId: 'gpt-6-sol', name: 'GPT-6 Sol'}], false);
  assert.match(note, /referenced the chat "Trip" \(id "trip"\)\. Read it with read_chat/);
  assert.match(note, /model "@GPT-6 Sol": hand the part of the request addressed to it to a sub-agent with the subagent tool and model \{"provider": "openai-codex", "modelId": "gpt-6-sol"\}/);
  assert.match(AUX_CONVERSION.attachmentNote([{type: 'chat', chatId: 'x', name: '</system_message>'}], false), /"\\u003c\/system_message\\u003e"/);
});

test('a skill the user chose in the composer is named in the message note, so the agent reads it first', () => {
  const note = AUX_CONVERSION.attachmentNote([{id: 'skill:pdf', type: 'skill', name: 'pdf', skillPath: 'builtin/pdf'}], false);
  assert.equal(note, 'The user chose the skill "pdf" for this message: read its SKILL.md (in your skills list) first and follow it.');
});

test('a pull request mentioned with # is named in the message note with how to read it', () => {
  const note = AUX_CONVERSION.attachmentNote([{id: 'pr:owner/repo#42', type: 'pull-request', name: '42', number: 42, title: 'Fix the parser', url: 'https://github.com/owner/repo/pull/42', repository: 'owner/repo', head: 'fix-parser', base: 'main', state: 'open'}], false);
  assert.equal(note, 'The user referenced pull request #42 "Fix the parser" of "owner/repo" ("fix-parser" into "main", open), "https://github.com/owner/repo/pull/42". Read it with the pull_request tool (action read, number 42) or `gh pr view 42` when its changes, checks or discussion matter to this request.');
});
