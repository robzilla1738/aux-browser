import assert from 'node:assert/strict';
import {test} from 'node:test';
import {claimFirstMessage, createDraftStore, handFirstMessage, isDurableScope, PENDING_KEY, restoredChoices} from './draft-store.ts';

const memory = () => {
  const items = new Map<string, string>();
  return {items, getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => void items.set(key, value), removeItem: (key: string) => void items.delete(key)};
};
function store(local = memory()) {
  const session = memory();
  const timers: {run(): void; cancelled: boolean}[] = [];
  const drafts = createDraftStore({session, local}, {later: run => (timers.push({run, cancelled: false}), timers.length - 1), cancel: handle => void (timers[handle as number]!.cancelled = true)});
  const tick = () => timers.filter(timer => !timer.cancelled).forEach(timer => ((timer.cancelled = true), timer.run()));
  return {drafts, session, local, tick};
}

test('durable scopes: a chat id and four host scopes', () => {
  assert.deepEqual(
    ['chat-1', 'new', 'mini-popup-account:2:new', 'mini-popup-account:2:launcher', 'sidepanel-page:p_abc', 'newtab-page:0e1f2a3b-0000-4000-8000-000000000000', 'sidepanel-page:other', 'command-bar:x'].map(isDurableScope),
    [true, false, true, true, true, true, false, false],
  );
});

test('writes wait 250 ms after the last change; an emptied draft goes at once; a chat id also goes to local storage', () => {
  const {drafts, session, local, tick} = store();
  drafts.write('chat-1', 'Hel');
  drafts.write('chat-1', 'Hello');
  assert.equal(session.items.size, 0);
  tick();
  assert.deepEqual([JSON.parse(session.items.get('aux.chat-draft.v3:chat-1')!), local.items.has('aux.chat-draft.v3:chat-1')], [{version: 2, plainText: 'Hello'}, true]);
  assert.deepEqual(drafts.read('chat-1'), {text: 'Hello', attachments: []});
  drafts.write('chat-1', '');
  assert.deepEqual([session.items.size, local.items.size], [0, 0]);
  drafts.write('new', 'Only here');
  tick();
  assert.deepEqual([session.items.has('aux.chat-draft.v3:new'), local.items.size], [true, 0]);
});

test('the older text-only draft is read when there is no newer one, and removed on the next write', () => {
  const {drafts, session, tick} = store();
  session.setItem('aux.chat-draft-text.v1:chat-2', 'Old words');
  assert.deepEqual(drafts.read('chat-2'), {text: 'Old words', attachments: []});
  drafts.write('chat-2', 'New words');
  tick();
  assert.equal(session.items.has('aux.chat-draft-text.v1:chat-2'), false);
});

test("a new chat's choices: saved per scope; restored without the model, and without access while access is remembered", () => {
  const {drafts} = store();
  const chosen = {model: {provider: 'p', modelId: 'm', thinkingLevel: 'off', fastMode: false}, permissionMode: 'full-access' as const, finalConfirm: true, projectId: 'p_1'};
  drafts.writeChoices('new', chosen);
  assert.deepEqual(drafts.readChoices('new'), chosen);
  assert.deepEqual(restoredChoices(chosen, true), {model: null, permissionMode: null, finalConfirm: null, projectId: 'p_1'});
  assert.deepEqual(restoredChoices(chosen, false), {...chosen, model: null});
});

test('the first message is claimed by the page that opens its chat, once, unless the claim is fifteen seconds old', () => {
  const {session} = store();
  handFirstMessage(session, 'chat-3', {role: 'user', content: 'Hi'});
  assert.equal(claimFirstMessage(session, 'other', 0, 'a'), undefined);
  const claim = claimFirstMessage(session, 'chat-3', 1_000, 'a')!;
  assert.deepEqual(claim.message, {role: 'user', content: 'Hi'});
  assert.equal(claimFirstMessage(session, 'chat-3', 5_000, 'b'), undefined);
  assert.ok(claimFirstMessage(session, 'chat-3', 16_001, 'c'));
  claim.release();
  assert.equal(session.items.has(PENDING_KEY), false);
});

test('a sent draft stays cleared in the other view, and an older send never clears a newer draft', () => {
  const local = memory(), panel = store(local).drafts, page = store(local).drafts;
  for (const [a, b] of [[panel, page], [page, panel]] as const) {
    a.write('chat1', 'Draft A', [], true);
    assert.equal(b.read('chat1')?.text, 'Draft A');
    b.write('chat1', 'Draft B', [], true);
    assert.equal(a.read('chat1')?.text, 'Draft B');
    b.write('chat1', '');
    assert.equal(a.read('chat1'), undefined);
    a.write('chat1', 'Sending', [], true);
    assert.equal(b.read('chat1')?.text, 'Sending');
    b.write('chat1', 'Newer', [], true);
    a.write('chat1', '');
    assert.equal(a.read('chat1')?.text, 'Newer');
  }
});
