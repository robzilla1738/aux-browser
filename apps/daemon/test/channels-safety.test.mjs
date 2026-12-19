import assert from 'node:assert/strict';
import {test} from 'node:test';
import {shortIdRef} from '../src/channels/helpers.ts';
import {CHANNEL_TEXT} from '../src/channels/pipeline.ts';
import {channel, DIRECT, GROUP, OWNER, STRANGER} from './channels-harness.mjs';

const dm = id => ({transportThreadId: `telegram:${id}`, transportChannelId: `telegram:${id}`, kind: 'direct', isThread: false});
const person = id => ({id, displayName: id, isBot: false});

test('only the owner says who approves pairings: the first sender approved in Settings is paired and no more', async () => {
  const prompts = [];
  const pairing = {postPairingPrompt: async (userId, prompt) => (prompts.push([userId, prompt.buttons.map(button => button.value)]), {messageId: `p${prompts.length}`, transportThreadId: `telegram:${userId}`})};
  const {say, pipeline, db, principals, approvers, posted, runs} = channel({access: 'pairing', transport: pairing});
  // A connection with no principal yet, as one made without an owner is.
  principals.clear();
  approvers.clear();
  const open = () => db.prepare('SELECT id, sender_id FROM channel_pairing_requests ORDER BY rowid').all().map(row => ({...row}));
  await say(person('first'), 'Hello.', {conversation: dm('first')});
  await pipeline.approvePairing(0, 'c1', open()[0].id);
  await pipeline.settled();
  assert.deepEqual([[...principals], [...approvers], runs], [['first'], [], [['chat-1', 'first']]], 'approved by the owner in Settings: paired, their held message run, and not an approver');
  // The next sender's request goes to the owner in Aux, not to the first sender, who cannot approve it from the channel.
  await say(person('second'), 'Hello.', {conversation: dm('second')});
  assert.deepEqual([prompts, posted.at(-1)], [[], '[second](tg://user?id=second), the bot owner can approve your pairing request in Aux under Settings > Channels > bot settings > Pairing.'.replace('[second](tg://user?id=second)', '@second')]);
  const ref = shortIdRef(open()[0].id), press = (userId, messageId, value = `approve:${ref}`) => pipeline.handleAction(0, {connectionId: 'c1', transportThreadId: `telegram:${userId}`, messageId, userId, value});
  await press('first', 'p1');
  assert.deepEqual([open().map(row => row.sender_id), [...principals]], [['second'], ['first']]);
  // Once the owner marks them an approver (Settings), the next request reaches them and their own approval message counts.
  approvers.add('first');
  await say(person('third'), 'Hello.', {conversation: dm('third')});
  const third = open().find(row => row.sender_id === 'third');
  assert.deepEqual(prompts, [['first', [`approve:${shortIdRef(third.id)}`, `deny:${shortIdRef(third.id)}`]]]);
  await press('second', 'p1', `approve:${shortIdRef(third.id)}`);
  await press('first', 'not-their-message', `approve:${shortIdRef(third.id)}`);
  assert.equal(principals.has('third'), false, 'not from someone unpaired, and not from another message');
  await press('first', 'p1', `approve:${shortIdRef(third.id)}`);
  await pipeline.settled();
  assert.deepEqual([[...principals], [...approvers]], [['first', 'third'], ['first']], 'approved by an approver: paired, and still no approver themselves');
});

test('a sender who is not paired is answered only so often: past the limit they are told once and nothing runs; a principal has no limit', async () => {
  const {say, runs, posted} = channel();
  for (let count = 0; count < 14; count++) await say(STRANGER, `Question ${count}`, {conversation: DIRECT});
  for (let count = 0; count < 14; count++) await say(OWNER, `Question ${count}`, {conversation: dm('owner')});
  await say(person('other'), 'Hello.', {conversation: dm('other')});
  assert.deepEqual([runs.filter(([, sender]) => sender === 'stranger').length, runs.filter(([, sender]) => sender === 'owner').length, runs.at(-1)[1]], [10, 14, 'other']);
  assert.deepEqual(posted, [CHANNEL_TEXT.tooFast]);
});

test('a run that fails or is stopped with no reply says so once; a run that replied says its reply', async () => {
  const outcomes = [({reply, status}) => (reply('Here you go.'), status('idle')), ({status}) => status('errored'), () => { throw new Error('The chat failed to load'); }, ({status}) => status('aborted'), ({reply, status}) => (reply('Half an ans'), status('errored'))];
  const {say, posted, calls} = channel({realOutbox: true, run: turn => outcomes.shift()(turn)});
  for (const [index, failing] of [[], [], ['The chat failed to load'], [], []].entries()) await say(OWNER, `Request ${index}`, {conversation: DIRECT, failing});
  assert.deepEqual(posted, ['Here you go.', CHANNEL_TEXT.runFailed, CHANNEL_TEXT.runFailed, CHANNEL_TEXT.runStopped, 'Half an ans']);
  // Only the run that succeeded is checked off; every message's 👀 is taken back.
  assert.deepEqual(calls.filter(([name, , emoji]) => name === 'react' && emoji === 'check').map(([, id]) => id), ['message-1']);
  assert.equal(calls.filter(([name, , emoji]) => name === 'unreact' && emoji === 'eyes').length, 5);
});

test('a reply the platform does not take is said once in the channel, and a part that arrived is never posted twice', async () => {
  // The first post's outcome is unknown: the reply is not sent again, and the channel gets the one line.
  let failing = 1;
  const sent = [], post = async (_to, message) => {
    if (failing-- > 0) throw new Error('fetch failed');
    sent.push(message.markdown);
    return {messageId: `m${sent.length}`};
  };
  const first = channel({realOutbox: true, transport: {post}});
  await first.say(OWNER, 'Hello.', {conversation: DIRECT, failing: ["Reply was generated but couldn't be delivered to Telegram (network error). Open this task in Aux to read it."]});
  assert.deepEqual(sent, ["Reply was generated but couldn't be delivered to Telegram (network error). Open this task in Aux to read it."]);
  const row = first.db.prepare('SELECT id, state FROM channel_outbox').get();
  assert.equal(row.state, 'reconcile_required');
  assert.equal(await first.outbox.tellUndelivered(0, row.id, {connectionId: 'c1', transportThreadId: 'telegram:77', transportChannelId: 'telegram:77', platform: 'telegram'}, () => 'again'), false, 'never a second time');
  assert.equal(sent.length, 1);
  // A long reply whose third part fails: the retry posts the third part only; when the attempts are spent the channel is told.
  const parts = [], long = `${'Line of the answer.\n'.repeat(450)}The end.`;
  let refuse = false;
  const second = channel({realOutbox: true, run: ({reply}) => reply(long), transport: {post: async (_to, message) => {
    if (refuse && parts.length === 2) throw new Error('HTTP 500');
    parts.push(message.markdown);
    return {messageId: `m${parts.length}`};
  }}});
  refuse = true;
  await second.say(OWNER, 'Tell me everything.', {conversation: DIRECT, failing: ["Reply was generated but couldn't be delivered to Telegram (HTTP 500). Open this task in Aux to read it."]});
  const waiting = second.db.prepare('SELECT id, state, platform_message_ids FROM channel_outbox').get(), target = () => ({connectionId: 'c1', transportThreadId: 'telegram:77', transportChannelId: 'telegram:77', platform: 'telegram'});
  assert.deepEqual([waiting.state, JSON.parse(waiting.platform_message_ids), parts.length, second.calls.filter(([name]) => name === 'retry').length], ['retry_wait', ['m1', 'm2'], 2, 1]);
  assert.equal(await second.outbox.tellUndelivered(0, waiting.id, target(), () => 'too early'), false, 'not while a retry is still to come');
  refuse = false;
  await second.outbox.recover(0, waiting.id, target);
  assert.deepEqual([second.db.prepare('SELECT state FROM channel_outbox').get().state, parts.length, parts.join('\n') === long, second.calls.filter(([name]) => name === 'edit').length], ['sent', 3, true, 1]);
  // Attempts spent: `failed`, told once.
  const third = channel({realOutbox: true, transport: {post: async (_to, message) => (parts.push(message.markdown), {messageId: 'm'}), edit: async () => { throw new Error('HTTP 500'); }}});
  await third.say(OWNER, 'Hello.', {conversation: DIRECT});
  const id = third.db.prepare('SELECT id FROM channel_outbox').get().id;
  third.db.prepare("UPDATE channel_outbox SET state = 'retry_wait', attempt_count = 7 WHERE id = ?").run(id);
  await third.outbox.recover(0, id, target);
  assert.equal(third.db.prepare('SELECT state FROM channel_outbox').get().state, 'failed');
  parts.length = 0;
  assert.deepEqual([await third.outbox.tellUndelivered(0, id, target(), () => 'Not delivered.'), await third.outbox.tellUndelivered(0, id, target(), () => 'Not delivered.'), parts], [true, false, ['Not delivered.']]);
});

test('a question or an approval is asked in the channel and answered there, by someone who may answer it', async () => {
  const cards = [];
  const {say, pipeline, chats, db, calls, suspensions, posted, principals} = channel({whileRunning: 'steer', transport: {postPrompt: async (_to, prompt) => (cards.push(prompt), {messageId: `card-${cards.length}`}), clearTyping: async () => {}}});
  principals.add('pat');
  const pending = () => ({...db.prepare('SELECT pending_tool_call_id, pending_kind, pending_requester_id FROM channel_conversations').get()});
  const suspend = (kind, toolCallId, request) => {
    chats.set('chat-1', {...chats.get('chat-1'), status: 'suspended', suspension: {toolCallId, kind, request}});
    return pipeline.suspended(0, 'chat-1', {toolCallId, kind, request});
  };
  const press = (userId, value) => pipeline.handleAction(0, {connectionId: 'c1', transportThreadId: GROUP.transportThreadId, messageId: `card-${cards.length}`, userId, value});
  await say(OWNER, 'Send the invoice.');
  // An approval: the card, the conversation's record (its run's requester when it is still held; here the run is over, so a
  // principal), and a press that counts only from someone paired, for this call, with one of this card's choices.
  // The card says what Allow does: a routine's reason names the access it runs unattended with.
  await suspend('approval', 'call-1', {scope: {kind: 'send'}, reason: 'Create this routine\nAccess: Full access (more than this chat\'s Guard: it runs unattended with it)'});
  assert.deepEqual(cards[0], {text: '*Guard approval required*\nscope: {"kind":"send"}\nCreate this routine\nAccess: Full access (more than this chat\'s Guard: it runs unattended with it)\n\n_Paused. Allow this request once, or deny it. A later request asks again._',
    buttons: [{label: 'Allow once', value: `card:${shortIdRef('call-1')}:allow`, style: 'primary'}, {label: 'Deny', value: `card:${shortIdRef('call-1')}:deny`, style: 'danger'}]});
  assert.deepEqual(pending(), {pending_tool_call_id: 'call-1', pending_kind: 'approval', pending_requester_id: null});
  await press('stranger', `card:${shortIdRef('call-1')}:allow`);
  await press('pat', `card:${shortIdRef('other-call')}:allow`);
  await press('pat', `card:${shortIdRef('call-1')}:confirm`);
  assert.deepEqual(suspensions, [], 'not from someone unpaired, for another call, or with another card\'s choice');
  // Another message while it waits is kept for later, and its sender told where to answer.
  await say({id: 'pat', displayName: 'Pat', isBot: false}, 'What is taking so long?');
  assert.match(posted.at(-1), /^This task is paused for Guard approval\./);
  await press('pat', `card:${shortIdRef('call-1')}:deny`);
  assert.deepEqual([suspensions, pending().pending_tool_call_id, calls.filter(([name]) => name === 'delete').map(([, id]) => id)], [[['chat-1', 'call-1', {verdict: 'deny', always: false}]], null, ['card-1']]);
  // A question: its options are the buttons; a press answers with the option, a typed reply with its text.
  const question = {questions: [{header: 'Format', question: 'PDF or Word?', options: [{label: 'PDF'}, {label: 'Word'}]}, {header: 'Copy', question: 'Who else?'}]};
  await suspend('ask-user-question', 'call-2', question);
  assert.deepEqual([cards[1].text, cards[1].buttons], ['*Format*\nPDF or Word?\n• Copy: Who else?\n\n_Pick an option or just reply with your answer._', [{label: 'PDF', value: `card:${shortIdRef('call-2')}:answer:0`}, {label: 'Word', value: `card:${shortIdRef('call-2')}:answer:1`}]]);
  await press('owner', `card:${shortIdRef('call-2')}:answer:1`);
  await suspend('ask-user-question', 'call-3', question);
  await say(OWNER, 'Neither, plain text.');
  assert.deepEqual(suspensions.slice(1), [['chat-1', 'call-2', {answers: [{header: 'Format', answer: 'Word'}]}], ['chat-1', 'call-3', {answers: [{header: 'Format', answer: 'Neither, plain text.'}]}]]);
  // A connection that shows no cards asks in text, with the options numbered.
  const plain = channel();
  await plain.say(OWNER, 'Export it.');
  plain.chats.set('chat-1', {...plain.chats.get('chat-1'), status: 'suspended', suspension: {toolCallId: 'call-4', kind: 'ask-user-question', request: question}});
  await plain.pipeline.suspended(0, 'chat-1', {toolCallId: 'call-4', kind: 'ask-user-question', request: question});
  assert.equal(plain.posted.at(-1), '*Format*\nPDF or Word?\n• Copy: Who else?\n\n1. PDF\n2. Word');
  // While its run is still held the card is its requester's: another principal's press does not count, theirs does.
  const live = channel({transport: {postPrompt: async () => ({messageId: 'card'})}, run: async ({chatId}) => {
    live.chats.set(chatId, {...live.chats.get(chatId), status: 'suspended', suspension: {toolCallId: 'call-5', kind: 'approval', request: {}}});
    await live.pipeline.suspended(0, chatId, {toolCallId: 'call-5', kind: 'approval', request: {}});
  }});
  live.principals.add('pat');
  await live.say(OWNER, 'Send it.');
  assert.equal(live.db.prepare('SELECT pending_requester_id FROM channel_conversations').get().pending_requester_id, 'owner');
  for (const userId of ['pat', 'owner']) await live.pipeline.handleAction(0, {connectionId: 'c1', transportThreadId: GROUP.transportThreadId, messageId: 'card', userId, value: `card:${shortIdRef('call-5')}:allow`});
  assert.deepEqual(live.suspensions, [['chat-1', 'call-5', {verdict: 'allow', always: false}]]);
});

test('a run waiting on an answer stops typing in the channel, and the answer starts it again (CLI-3)', async t => {
  t.mock.timers.enable({apis: ['setInterval']});
  let typed = 0, carryOn;
  const waiting = new Promise(resolve => { carryOn = resolve; });
  const live = channel({transport: {postPrompt: async () => ({messageId: 'card'}), setTyping: async () => void typed++, clearTyping: async () => {}}, run: async ({chatId}) => {
    live.chats.set(chatId, {...live.chats.get(chatId), status: 'suspended', suspension: {toolCallId: 'call-6', kind: 'approval', request: {}}});
    await live.pipeline.suspended(0, chatId, {toolCallId: 'call-6', kind: 'approval', request: {}});
    await waiting;
  }});
  // The interval's calls go through a promise: let them land before counting.
  const tick = async ms => { t.mock.timers.tick(ms); await new Promise(resolve => setImmediate(resolve)); };
  const said = live.say(OWNER, 'Send it.');
  while (!live.db.prepare('SELECT pending_tool_call_id FROM channel_conversations').get()?.pending_tool_call_id) await new Promise(resolve => setImmediate(resolve));
  assert.equal(typed, 1, 'typing as the run began');
  await tick(20_000);
  assert.equal(typed, 1, 'none while the card waits');
  await live.pipeline.handleAction(0, {connectionId: 'c1', transportThreadId: GROUP.transportThreadId, messageId: 'card', userId: 'owner', value: `card:${shortIdRef('call-6')}:allow`});
  assert.equal(typed, 2, 'the answer starts it again');
  await tick(5_000);
  assert.equal(typed, 3, 'and it keeps going while the run does');
  carryOn();
  await said;
  await tick(10_000);
  assert.equal(typed, 3, 'until the run ends');
});
