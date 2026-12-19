import assert from 'node:assert/strict';
import {test} from 'node:test';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {setTimeout as delay} from 'node:timers/promises';
import {createSimulatorStreams, readSimulatorFrames} from './namespaces/code-simulator-stream.mjs';

const id = '7CCDB840-E595-4F43-8191-47D925EDC171';
const input = {deviceId: id, viewerId: 'first'};
const jpeg = byte => Buffer.from([0xff, 0xd8, byte, 0xff, 0xd9]);
const packet = byte => Buffer.concat([Buffer.from([0, 0, 0, 5]), jpeg(byte)]);
function harness(options = {}) {
  const children = [], stopped = [];
  const streams = createSimulatorStreams({
    list: async () => ({devices: [{id, booted: true}]}), toolEnv: async () => ({}), findInput: async () => '/opt/homebrew/bin/axe',
    processes: () => ({
      launch(file, args) {
        assert.equal(file, '/opt/homebrew/bin/axe');
        assert.deepEqual(args, ['stream-video', '--format', 'raw', '--fps', '20', '--scale', '0.75', '--quality', '80', '--udid', id]);
        const child = Object.assign(new EventEmitter(), {pid: 2345, stdout: new PassThrough(), stderr: new PassThrough()});
        children.push(child);
        return child;
      },
      async terminate(child) { stopped.push(child); },
    }),
    refuse: (_, message) => Error(message), ...options,
  });
  return {...streams, children, stopped};
}
test('raw frames accept split headers and bodies, reject malformed and excessive lengths before allocation', () => {
  const seen = [];
  const read = readSimulatorFrames(frame => seen.push(frame));
  const data = Buffer.concat([packet(1), packet(2)]);
  for (const byte of data.subarray(0, 8)) read(Buffer.of(byte));
  read(data.subarray(8));
  assert.deepEqual(seen, [jpeg(1), jpeg(2)]);
  for (const bytes of [Buffer.from([0, 0, 0, 0]), Buffer.from([255, 255, 255, 255]), Buffer.concat([Buffer.from([0, 0, 0, 4]), Buffer.alloc(4)])])
    assert.throws(() => readSimulatorFrames(() => {})(bytes), /Invalid simulator/);
});
test('viewers share a supervised process and only the latest frame; release cannot close another owner', async () => {
  const h = harness();
  const a = h.read('owner-a', input), b = h.read('owner-b', input);
  await delay(0);
  assert.equal(h.children.length, 1);
  h.children[0].stdout.write(packet(1));
  assert.deepEqual(await a, {sequence: 1, image: jpeg(1).toString('base64'), mimeType: 'image/jpeg'});
  assert.deepEqual(await a, await b);
  h.children[0].stdout.write(Buffer.concat([packet(2), packet(3)]));
  assert.equal((await h.read('owner-a', {...input, after: 1})).sequence, 3);
  const waiting = h.read('owner-b', {...input, after: 3});
  h.read('owner-a', {...input, close: true});
  assert.equal(h.stopped.length, 0);
  h.read('owner-b', {...input, close: true});
  assert.equal(await waiting, null);
  assert.deepEqual(h.stopped, h.children);
  await h.stop();
  assert.throws(() => h.read('owner-a', input), /stopping/);
});
test('a disconnected reader expires, and an unmounted or unrecognized device never starts capturing', async () => {
  const h = harness({pollMs: 5, idleMs: 25});
  assert.equal(await h.read('owner', input), null);
  await delay(40);
  assert.deepEqual(h.stopped, h.children);
  assert.equal(h.stopped.length, 1);
  await h.stop();
  for (const devices of [[], [{id, booted: false}]]) {
    const denied = harness({list: async () => ({devices})});
    await assert.rejects(denied.read('owner', input), /available simulator/);
    assert.equal(denied.children.length, 0);
  }
  let resolve;
  const pending = harness({list: () => new Promise(done => { resolve = done; })});
  const early = pending.read('owner', input);
  pending.read('owner', {...input, close: true});
  resolve({devices: [{id, booted: true}]});
  await early;
  await delay(0);
  assert.equal(pending.children.length, 0);
});
test('bad data rejects waiting callers, terminates the encoder, and permits a fresh attempt', async () => {
  const h = harness();
  const first = h.read('owner', input);
  await delay(0);
  h.children[0].stdout.write(Buffer.alloc(4));
  await assert.rejects(first, /unreadable live frame/);
  assert.equal(h.stopped.length, 1);
  const retry = h.read('owner', input);
  await delay(0);
  h.children[1].stdout.write(packet(9));
  assert.equal((await retry).sequence, 1);
  await h.stop();
  assert.equal(h.stopped.length, 2);
});
