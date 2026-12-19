// Which chats are run from the phone (src/remote/phone-messages.ts): Computer Use brings a Mac app forward only for a chat
// whose latest message a paired phone sent, so a person working at the Mac never has their windows rearranged.
import assert from 'node:assert/strict';
import {test} from 'node:test';

const {commandTimestamps, fromPhone, notePhoneMessage} = await import(new URL('../src/remote/phone-messages.ts', import.meta.url).href);
const {createRemoteHandler} = await import(new URL('../src/remote/handler.ts', import.meta.url).href);

test('a chat started, followed up or steered from the phone is known by its message, and only that message', async () => {
  const sockets = [];
  const handler = createRemoteHandler({accountId: 7, call: async () => ({}), deliver: () => {},
    openLocal: () => { const socket = {sent: [], send: text => socket.sent.push(text), close() {}, onMessage() {}, onClose() {}}; sockets.push(socket); return socket; }});
  handler.receive({ch: 'rpc', id: 'r1', dir: 'req', path: 'sessions.createAndPrompt', payload: {id: 'chat-a', message: {role: 'user', content: 'Open PhotoCraft', timestamp: 1000}}});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fromPhone(7, 'chat-a', 1000), true);
  assert.equal(fromPhone(7, 'chat-a', 999), false, 'a message the Mac sent is not the phone\'s');
  assert.equal(fromPhone(8, 'chat-a', 1000), false, 'another account\'s chat is its own');

  handler.receive({ch: 'ws', id: 'w1', dir: 'open', path: '/agents/chat/chat-b'});
  handler.receive({ch: 'ws', id: 'w1', dir: 'frame', payload: {op: 'command', protocolVersion: 1, commandId: 'c1', command: {type: 'prompt', message: {role: 'user', content: 'Draw a smiley', timestamp: 2000}}}});
  handler.receive({ch: 'ws', id: 'w1', dir: 'frame', payload: {op: 'command', commandId: 'c2', command: {type: 'interrupt'}}});
  assert.equal(fromPhone(7, 'chat-b', 2000), true);
  assert.equal(sockets[0].sent.length, 2, 'every frame still reaches the chat');
  handler.receive({ch: 'ws', id: 'w2', dir: 'open', path: '/ws/event-bus?pattern=session:chat-c'});
  handler.receive({ch: 'ws', id: 'w2', dir: 'frame', payload: {op: 'command', command: {type: 'prompt', message: {role: 'user', timestamp: 3000}}}});
  assert.equal(fromPhone(7, 'chat-c', 3000), false, 'only a chat\'s own socket carries its messages');
});

test('a command\'s user messages are read with their attachments beside them; others carry none', () => {
  assert.deepEqual(commandTimestamps({op: 'command', command: {type: 'steer', message: [{role: 'user-message-metadata', attachments: []}, {role: 'user', timestamp: 5}]}}), [5]);
  assert.deepEqual(commandTimestamps({op: 'command', command: {type: 'continue'}}), []);
  assert.deepEqual(commandTimestamps({op: 'subscribe'}), []);
  notePhoneMessage(7, 'chat-d', 'soon');
  assert.equal(fromPhone(7, 'chat-d', 'soon'), false);
});
