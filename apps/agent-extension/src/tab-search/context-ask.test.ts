import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {AuxChrome} from '../platform/chrome.ts';
import type {Daemon} from '../platform/daemon.ts';
import type {CommandContext} from './context.ts';
import {askWithContext} from './context-ask.ts';
import {translator} from './strings.ts';

const english = translator(() => '');
const context = {success: true, generation: 'g1'} as CommandContext;
const item = {id: 'i', title: 't', kind: 'aux-context-action', action: 'ask-page', text: 'why'} as const;
const receipt = {
  success: true,
  token: 'tok',
  action: 'ask-page',
  query: 'why',
  accountId: 4,
  profileId: 'P1',
  ownerGeneration: 'o1',
  windowId: 9,
  originTargetId: 'T1',
  references: [{targetId: 'T1', url: 'https://a.example/', name: '', documentCapability: 'cap1'}, {targetId: 'T2', url: 'https://b.example/', name: 'B', documentCapability: 'cap2'}],
};

/** `host` answers each commitCommand kind; `session` is what the daemon returns for the new chat. */
function ask(host: Record<string, object> = {}, session: unknown = {id: 'chat_1'}, binding = {accountId: 4, browserProfile: {profileId: 'P1'}}, kept: Record<string, unknown> = {}, models: unknown[] = [{provider: 'anthropic', id: 'm1'}]) {
  const calls: unknown[][] = [];
  const replies: Record<string, object> = {'context-ask': receipt, 'context-ask-authorize': receipt, 'context-ask-open': {success: true}, ...host};
  const chrome = {auxBrowserPreferences: {commitCommand: async (request: {kind: string}) => (calls.push(['host', request]), replies[request.kind])}, storage: {local: {get: async () => kept}}} as unknown as AuxChrome;
  const daemon = {binding: async () => binding, query: async () => models, mutate: async (path: string, input: object) => (calls.push([path, input]), session)} as unknown as Daemon;
  const tools = {chrome, text: english, copy: async () => {}, loadDaemon: async () => daemon, now: () => 5_000};
  return {calls, done: askWithContext(item, context, tools)};
}

test('the five steps: prepare, check the profile, authorize, create the chat, open it', async () => {
  const {calls, done} = ask();
  await done;
  assert.deepEqual(calls, [
    ['host', {generation: 'g1', kind: 'context-ask', action: 'ask-page', text: 'why'}],
    ['host', {generation: 'g1', kind: 'context-ask-authorize', token: 'tok'}],
    ['sessions.createAndPrompt', {
      accountId: 4,
      trigger: {type: 'user', source: 'remix'},
      runtimeConfig: {finalConfirm: true},
      activeTabTargetId: 'T1',
      browserBinding: {profileId: 'P1', browserMode: 'default', windowId: 9, anchorTargetId: 'T1'},
      message: [
        {role: 'user-message-metadata', timestamp: 4_999, attachments: [
          {id: 'tab:T1', type: 'tab', targetId: 'T1', url: 'https://a.example/', name: 'https://a.example/', documentCapability: 'cap1'},
          {id: 'tab:T2', type: 'tab', targetId: 'T2', url: 'https://b.example/', name: 'B', documentCapability: 'cap2'},
        ]},
        {role: 'user', content: 'why', timestamp: 5_000},
      ],
    }],
    ['host', {generation: 'g1', kind: 'context-ask-open', token: 'tok', sessionId: 'chat_1'}],
  ]);
});

test("the chat asks before acting unless Settings' default for actions says not to", async () => {
  const {calls, done} = ask({}, {id: 'chat_1'}, undefined, {'aux.last-final-confirm.v2': 'false'});
  await done;
  assert.deepEqual((calls.find(([path]) => path === 'sessions.createAndPrompt')![1] as {runtimeConfig: object}).runtimeConfig, {finalConfirm: false});
});

test('a receipt that is refused or incomplete stops before anything is sent on', async () => {
  for (const [prepared, message] of [
    [{success: false, error: 'No page here'}, /^Error: No page here$/],
    [{...receipt, references: []}, /could not be retained/],
    [{...receipt, references: Array(501).fill(receipt.references[0])}, /could not be retained/],
    [{...receipt, query: '  '}, /could not be retained/],
    [{...receipt, originTargetId: undefined}, /could not be retained/],
    [{...receipt, references: [{targetId: 'T1', url: 'https://a.example/'}]}, /could not be retained/],
  ] as const) {
    const {calls, done} = ask({'context-ask': prepared});
    await assert.rejects(done, message);
    assert.equal(calls.length, 1);
  }
});

test('another account or profile stops before authorization', async () => {
  for (const binding of [{accountId: 5, browserProfile: {profileId: 'P1'}}, {accountId: 4, browserProfile: {profileId: 'P2'}}, {accountId: 4, browserProfile: null}]) {
    const {calls, done} = ask({}, {id: 'chat_1'}, binding as never);
    await assert.rejects(done, /The original profile changed\. Reopen the command bar\./);
    assert.equal(calls.length, 1);
  }
});

test('an authorized receipt that differs in any field creates no chat', async () => {
  for (const changed of [{...receipt, windowId: 10}, {...receipt, references: [receipt.references[0]]}, {...receipt, references: [receipt.references[0], {...receipt.references[1], url: 'https://c.example/'}]}, {success: false}]) {
    const {calls, done} = ask({'context-ask-authorize': changed});
    await assert.rejects(done, /Page context changed before submission\./);
    assert.deepEqual(calls.map(call => call[0]), ['host', 'host']);
  }
});

test('a chat id the daemon would not have made is not opened', async () => {
  for (const session of [null, {}, {id: 7}, {id: ''}, {id: 'a b'}, {id: 'x'.repeat(129)}]) {
    const {calls, done} = ask({}, session);
    await assert.rejects(done, /The session response was unavailable\. Check chat history before retrying\./);
    assert.equal(calls.length, 3);
  }
});

test("when the chat cannot be shown, the message says it exists and adds the host's reason", async () => {
  await assert.rejects(ask({'context-ask-open': {success: false, error: 'Window closed.'}}).done, /^Error: Chat created, but its original page or window changed\. Open it from chat history\. Window closed\.$/);
});

test('with no provider connected nothing is authorized or asked, and the bar says where one is added', async () => {
  const {calls, done} = ask({}, {id: 'chat_1'}, undefined, {}, []);
  await assert.rejects(done, /Connect your provider in Settings > Models\./);
  assert.deepEqual(calls.map(([kind, request]) => (kind === 'host' ? (request as {kind: string}).kind : kind)), ['context-ask']);
});
