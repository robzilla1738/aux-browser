// The operator's AuxActor transport: a browser target that accepts the socket but never answers
// cannot hold a computer-use turn open forever. A call that misses its limit fails alone and its surface
// lives on (D-7): an act is stopped where it is; the socket is retired, so later calls reconnect, only when
// getVersion goes unanswered too.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createActorTransport} from './computer/transport.mjs';

class Socket {
  static made = [];
  constructor(url, options) {
    this.url = url;
    this.options = options;
    this.listeners = new Map();
    this.sent = [];
    this.closed = false;
    Socket.made.push(this);
    queueMicrotask(() => this.emit('open'));
  }
  addEventListener(name, listener) { this.listeners.set(name, listener); }
  removeEventListener(name) { this.listeners.delete(name); }
  emit(name, event = {}) { this.listeners.get(name)?.(event); }
  send(text) { this.sent.push(JSON.parse(text)); }
  close() { this.closed = true; this.emit('close'); }
}
const json = body => ({ok: true, json: async () => body});
const fetchFor = path => path.endsWith('/json/challenge') ? json({challengeId: 'c', challenge: 'challenge'})
  : path.endsWith('/json/auth/session') ? json({token_type: 'AuxSessionToken', access_token: 'token'})
  : json({webSocketDebuggerUrl: 'ws://browser/devtools/browser/1'});

const until = async check => {
  for (let wait = 0; !check() && wait < 200; wait++) await new Promise(resolve => setTimeout(resolve, 5));
};

test('an unanswered operational AuxActor call times out, and a browser silent to getVersion too has its session closed', async () => {
  Socket.made = [];
  const transport = createActorTransport({host: 'browser', sign: async () => 'signed', fetch: url => fetchFor(String(url)), WebSocket: Socket, timeoutMs: 5});
  await assert.rejects(transport.call('observe', {chat: 'c', surfaceId: 's'}), {code: 'timeout', message: 'The browser did not answer AuxActor.observe in time'});
  assert.equal(Socket.made.length, 1);
  await until(() => Socket.made[0].closed);
  assert.equal(Socket.made[0].closed, true);
  assert.deepEqual(Socket.made[0].sent.map(sent => sent.method), ['AuxActor.observe', 'AuxActor.getVersion'], 'nothing destroys the surface (D-7)');
});

test('a call that misses its limit fails alone: its surface lives on, a late act is stopped, and a browser that answers getVersion keeps every surface', async () => {
  Socket.made = [];
  const transport = createActorTransport({host: 'browser', sign: async () => 'signed', fetch: url => fetchFor(String(url)), WebSocket: Socket, timeoutMs: 20});
  const closed = [], closes = [];
  transport.onEvent((event, params) => event === 'surfaceClosed' && closed.push(params.surfaceId));
  transport.onClose(() => closes.push('closed'));
  const slow = transport.call('observe', {chat: 'c', surfaceId: 's1'});
  const other = transport.call('act', {chat: 'c', surfaceId: 's2', actions: [{type: 'wait', until: 'time', ms: 200}]});
  await assert.rejects(slow, {code: 'timeout'});
  const ws = Socket.made[0];
  await until(() => ws.sent.some(sent => sent.method === 'AuxActor.getVersion'));
  const check = ws.sent.find(sent => sent.method === 'AuxActor.getVersion');
  ws.emit('message', {data: JSON.stringify({id: check.id, result: {contract: 'aux.actor.v1'}})});
  assert.deepEqual(closed, [], 'the late surface\'s handle still works (D-7)');
  assert.equal(ws.sent.some(sent => sent.method === 'AuxActor.destroySurface' || sent.method === 'AuxActor.stop'), false, 'a late read leaves the surface as it is');
  // The other surface's call still gets its answer on the same session.
  ws.emit('message', {data: JSON.stringify({id: ws.sent.find(sent => sent.method === 'AuxActor.act').id, result: {ok: true}})});
  assert.deepEqual(await other, {ok: true});
  // A late act is stopped where it is, so the surface's next call isn't busy; the surface stays.
  const late = transport.call('act', {chat: 'c', surfaceId: 's1', actions: [{type: 'click'}]});
  await assert.rejects(late, {code: 'timeout'});
  assert.deepEqual(ws.sent.filter(sent => sent.method === 'AuxActor.stop').map(sent => sent.params), [{chat: 'c', surfaceId: 's1'}]);
  assert.deepEqual([closed, ws.sent.some(sent => sent.method === 'AuxActor.destroySurface')], [[], false]);
  assert.deepEqual([ws.closed, closes, Socket.made.length], [false, [], 1]);
  transport.close();
});

test('an approved-origin navigation stops on timeout and the same surface still answers', async () => {
  Socket.made = [];
  const transport = createActorTransport({host: 'browser', sign: async () => 'signed', fetch: url => fetchFor(String(url)), WebSocket: Socket, timeoutMs: 20});
  const closed = [];
  transport.onEvent((event, params) => event === 'surfaceClosed' && closed.push(params.surfaceId));
  const target = {chat: 'c', surfaceId: 's1'};
  const navigation = transport.call('act', {...target, observationId: 1, approvedOrigin: 'https://elsewhere.test',
    stopOnFailure: true, actions: [{id: 'navigate', type: 'navigate', url: 'https://elsewhere.test/report'}]});
  await assert.rejects(navigation, {code: 'timeout'});
  const ws = Socket.made[0];
  const message = method => ws.sent.find(sent => sent.method === `AuxActor.${method}`);
  const answer = (method, result) => ws.emit('message', {data: JSON.stringify({id: message(method).id, result})});
  await until(() => message('stop') && message('getVersion'));
  assert.deepEqual(message('stop').params, target);
  assert.equal(message('act').params.approvedOrigin, 'https://elsewhere.test');
  answer('stop', {contract: 'aux.actor.v1', surfaceIds: ['s1']});
  answer('getVersion', {contract: 'aux.actor.v1'});
  answer('act', {contract: 'aux.actor.v1', results: [{id: 'navigate', status: 'cancelled', dispatched: false}]});
  const observe = transport.call('observe', target);
  await until(() => message('observe'));
  assert.deepEqual(message('observe').params, target);
  answer('observe', {observation: {observationId: 2}});
  assert.deepEqual(await observe, {observation: {observationId: 2}});
  assert.deepEqual([closed, message('destroySurface'), Socket.made.length], [[], undefined, 1]);
  transport.close();
});

test('confirmationRequested suspends the call timeout until confirmationAnswered, then resumes it', async () => {
  Socket.made = [];
  const transport = createActorTransport({host: 'browser', sign: async () => 'signed', fetch: url => fetchFor(String(url)), WebSocket: Socket, timeoutMs: 25});
  const act = transport.call('act', {chat: 'c', surfaceId: 's1', actions: [{type: 'click'}]});
  const actSettled = act.then(() => null, error => error);
  await new Promise(resolve => setTimeout(resolve, 5));
  const ws = Socket.made[0];
  ws.emit('message', {data: JSON.stringify({method: 'AuxActor.confirmationRequested', params: {surfaceId: 's1', dialogId: 'd1', origin: 'http://localhost:3000'}})});

  // Wait far longer than timeoutMs + stepMs while user approval is pending: must NOT time out.
  await new Promise(resolve => setTimeout(resolve, 90));
  assert.equal(ws.closed, false, 'socket must remain open while confirmationRequested awaits user approval');

  // Unrelated surface s2 is NOT paused by s1's confirmation (its timeout closes the session, retiring s1's act too).
  const other = transport.call('observe', {chat: 'c', surfaceId: 's2'});
  await assert.rejects(other, {code: 'timeout'});
  assert.equal((await actSettled)?.code, 'session-closed');

  // Reconnect and verify confirmationAnswered resumes the timeout (allowing a prompt reply, or timing out if silent after).
  Socket.made = [];
  const transport2 = createActorTransport({host: 'browser', sign: async () => 'signed', fetch: url => fetchFor(String(url)), WebSocket: Socket, timeoutMs: 25});
  const act2 = transport2.call('act', {chat: 'c', surfaceId: 's1', actions: [{type: 'click'}]});
  await new Promise(resolve => setTimeout(resolve, 5));
  const ws2 = Socket.made[0];
  ws2.emit('message', {data: JSON.stringify({method: 'AuxActor.confirmationRequested', params: {surfaceId: 's1', dialogId: 'd2', origin: 'http://localhost:3000'}})});
  await new Promise(resolve => setTimeout(resolve, 80));
  ws2.emit('message', {data: JSON.stringify({method: 'AuxActor.confirmationAnswered', params: {surfaceId: 's1', dialogId: 'd2', origin: 'http://localhost:3000', granted: true, by: 'respond'}})});
  ws2.emit('message', {data: JSON.stringify({id: ws2.sent[0].id, result: {ok: true}})});
  assert.deepEqual(await act2, {ok: true});

  // After confirmationAnswered, a browser that never finishes the act still times out cleanly.
  const stuck = transport2.call('act', {chat: 'c', surfaceId: 's1', actions: [{type: 'click'}]});
  await new Promise(resolve => setTimeout(resolve, 5));
  ws2.emit('message', {data: JSON.stringify({method: 'AuxActor.confirmationRequested', params: {surfaceId: 's1', dialogId: 'd3', origin: 'http://localhost:3000'}})});
  await new Promise(resolve => setTimeout(resolve, 40));
  ws2.emit('message', {data: JSON.stringify({method: 'AuxActor.confirmationAnswered', params: {surfaceId: 's1', dialogId: 'd3', origin: 'http://localhost:3000', granted: true, by: 'respond'}})});
  await assert.rejects(stuck, {code: 'timeout'});
  transport2.close();
});

test('a held page dialog pauses the surface\'s call timeout until it is answered or the browser dismisses it', async () => {
  Socket.made = [];
  const transport = createActorTransport({host: 'browser', sign: async () => 'signed', fetch: url => fetchFor(String(url)), WebSocket: Socket, timeoutMs: 25});
  const act = transport.call('act', {chat: 'c', surfaceId: 's1', actions: [{type: 'click'}]});
  await new Promise(resolve => setTimeout(resolve, 5));
  const ws = Socket.made[0];
  ws.emit('message', {data: JSON.stringify({method: 'AuxActor.dialogOpened', params: {surfaceId: 's1', dialogId: 'js-1', dialogType: 'confirm', message: 'Sure?'}})});
  await new Promise(resolve => setTimeout(resolve, 90));
  assert.equal(ws.closed, false, 'the act waits while the dialog is held');
  const answered = transport.call('respond', {chat: 'c', surfaceId: 's1', dialogId: 'js-1', accept: true});
  await until(() => ws.sent.some(message => message.method === 'AuxActor.respond'));
  ws.emit('message', {data: JSON.stringify({id: ws.sent.find(message => message.method === 'AuxActor.respond').id, result: {handled: true}})});
  await answered;
  ws.emit('message', {data: JSON.stringify({id: ws.sent[0].id, result: {ok: true}})});
  assert.deepEqual(await act, {ok: true});
  // A dialog nobody answered is dismissed by the browser (dialog-ui): the timer runs again.
  const stuck = transport.call('act', {chat: 'c', surfaceId: 's1', actions: [{type: 'click'}]});
  await new Promise(resolve => setTimeout(resolve, 5));
  ws.emit('message', {data: JSON.stringify({method: 'AuxActor.dialogOpened', params: {surfaceId: 's1', dialogId: 'js-2', dialogType: 'alert', message: 'Hi'}})});
  await new Promise(resolve => setTimeout(resolve, 60));
  ws.emit('message', {data: JSON.stringify({method: 'AuxActor.interference', params: {surfaceId: 's1', kind: 'dialog-ui', blocked: true}})});
  await assert.rejects(stuck, {code: 'timeout'});
  transport.close();
});

test('non-wait actions do not inflate timeout by 5000ms while declared wait actions extend the timeout cleanly', async () => {
  Socket.made = [];
  const transport = createActorTransport({host: 'browser', sign: async () => 'signed', fetch: url => fetchFor(String(url)), WebSocket: Socket, timeoutMs: 20});
  const start = Date.now();
  await assert.rejects(
    transport.call('act', {chat: 'c', surfaceId: 's1', actions: [{type: 'click'}, {type: 'type', text: 'hi'}]}),
    {code: 'timeout'},
  );
  const elapsed = Date.now() - start;
  assert.ok(elapsed < 500, `non-wait actions should not add 5000ms per action (took ${elapsed}ms)`);

  // A declared wait action respects its wait ms cleanly before timing out or resolving.
  Socket.made = [];
  const transport2 = createActorTransport({host: 'browser', sign: async () => 'signed', fetch: url => fetchFor(String(url)), WebSocket: Socket, timeoutMs: 20});
  const waited = transport2.call('act', {chat: 'c', surfaceId: 's1', actions: [{type: 'wait', until: 'time', ms: 120}]});
  await new Promise(resolve => setTimeout(resolve, 80));
  const ws = Socket.made[0];
  assert.equal(ws.closed, false, 'declared wait action keeps call alive past base timeoutMs');
  ws.emit('message', {data: JSON.stringify({id: ws.sent[0].id, result: {waited: true}})});
  assert.deepEqual(await waited, {waited: true});
  transport2.close();
});

test('a createSurface that missed its limit destroys the surface its late answer names', async () => {
  Socket.made = [];
  const transport = createActorTransport({host: 'browser', sign: async () => 'signed', fetch: url => fetchFor(String(url)), WebSocket: Socket, timeoutMs: 20});
  await assert.rejects(transport.call('createSurface', {chat: 'c', kind: 'background-tab', url: 'https://a.test/'}), {code: 'timeout'});
  const ws = Socket.made[0];
  await until(() => ws.sent.some(sent => sent.method === 'AuxActor.getVersion'));
  ws.emit('message', {data: JSON.stringify({id: ws.sent.find(sent => sent.method === 'AuxActor.getVersion').id, result: {contract: 'aux.actor.v1'}})});
  const created = ws.sent.find(sent => sent.method === 'AuxActor.createSurface');
  ws.emit('message', {data: JSON.stringify({id: created.id, result: {surface: {surfaceId: 'late-1', kind: 'background-tab'}}})});
  assert.deepEqual(ws.sent.filter(sent => sent.method === 'AuxActor.destroySurface').map(sent => sent.params), [{chat: 'c', surfaceId: 'late-1'}]);
  transport.close();
});

test('with no installation key the transport refuses before it contacts the browser', async () => {
  const asked = [];
  const transport = createActorTransport({host: 'browser', fetch: url => { asked.push(String(url)); throw Error('contacted'); }, timeoutMs: 20});
  await assert.rejects(transport.call('getVersion'), {code: 'unavailable', message: 'The installation key is not available outside Aux.'});
  assert.deepEqual(asked, []);
});

test('action.expect.ms extends call timeout and close() while opening is in flight rejects without leaking the socket', async () => {
  Socket.made = [];
  const transport = createActorTransport({host: 'browser', sign: async () => 'signed', fetch: url => fetchFor(String(url)), WebSocket: Socket, timeoutMs: 20});
  const expecting = transport.call('act', {chat: 'c', surfaceId: 's1', actions: [{type: 'click', expect: {ms: 120}}]});
  await new Promise(resolve => setTimeout(resolve, 80));
  const ws = Socket.made[0];
  assert.equal(ws.closed, false, 'action.expect.ms keeps the call alive past base timeoutMs');
  ws.emit('message', {data: JSON.stringify({id: ws.sent[0].id, result: {ok: true}})});
  assert.deepEqual(await expecting, {ok: true});
  transport.close();

  // close() while fetch/opening is still pending must reject the caller and never leave an open socket behind.
  Socket.made = [];
  let finishFetch;
  const pendingFetch = () => new Promise(resolve => { finishFetch = resolve; });
  const closing = createActorTransport({host: 'browser', sign: async () => 'signed', fetch: pendingFetch, WebSocket: Socket, timeoutMs: 100});
  const call = closing.call('getVersion');
  await new Promise(resolve => setTimeout(resolve, 10));
  closing.close();
  finishFetch?.(await fetchFor('http://127.0.0.1:45203/json/version'));
  await assert.rejects(call, {code: 'session-closed'});
  assert.ok(Socket.made.every(socket => socket.closed), 'no socket left open after close() during opening');
});
