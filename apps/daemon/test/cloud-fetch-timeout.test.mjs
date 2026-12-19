import assert from 'node:assert/strict';
import {test} from 'node:test';
import {plainService} from './helpers.mjs';

await plainService();

const {createCloudAccount} = await import(new URL('../src/auth/cloud-account.ts', import.meta.url).href);
const {watchedFetch} = await import(new URL('../src/auth/transfer-fetch.ts', import.meta.url).href);
const {REQUEST_TIMEOUT_MS} = await import(new URL('../src/auth/service.ts', import.meta.url).href);

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const aborted = signal => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), {once: true}));

test('a control call is limited as a whole; a transfer is not, and the caller can end it', async t => {
  const session = {accessToken: 'a', refreshToken: 'r', expiresAt: Date.now() + 3_600_000};
  const registry = {reload() {}, getSession: () => session, getAccount: () => ({id: 0, userId: 'u1', mode: 'cloud'}), getAll: () => ({accounts: []})};
  const account = createCloudAccount({registry, service: {request: async () => ({})}, settings: () => ({get: () => undefined})});
  const limits = [], signals = [], timeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, 'timeout', ms => (limits.push(ms), timeout.call(AbortSignal, ms)));
  t.mock.method(globalThis, 'fetch', async (_url, init) => (signals.push(init.signal), new Response('{}')));
  await account.authenticatedFetch(0, 'GET', '/sync/sessions');
  await account.authenticatedFetch(0, 'POST', '/attachments/x/commit', {timeoutMs: 90_000});
  await account.authenticatedFetch(0, 'PUT', '/attachments/x/object-upload', {body: new Uint8Array(8)});
  await account.authenticatedFetch(0, 'GET', '/attachments/x/content', {transfer: true});
  assert.deepEqual(limits, [REQUEST_TIMEOUT_MS, 90_000], 'the transfers have no limit as a whole');
  const caller = new AbortController();
  await account.authenticatedFetch(0, 'GET', '/attachments/x/content', {transfer: true, signal: caller.signal});
  caller.abort();
  assert.equal(signals.at(-1).aborted, true, 'the caller\'s signal ends it');
});

test('an upload or download that keeps moving goes through however long it takes; one that stops is ended', async t => {
  const idleMs = 100;
  // The service takes the upload slowly but steadily: 40 ms a chunk, far longer than the idle limit in all.
  // One mock, its answer changed for each case (several mocks of one property don't all come undone).
  const fetching = t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const reader = init.body.getReader();
    let size = 0;
    for (let read = await reader.read(); !read.done; read = await reader.read()) [size] = [size + read.value.byteLength, await pause(40)];
    return Response.json({size, length: init.headers.get('content-length')});
  });
  const sent = await watchedFetch('https://api.getaux.co/attachments/x/object-upload', {method: 'PUT', body: new Uint8Array(10 * 64 * 1024), transfer: true, timeoutMs: 1, idleMs});
  assert.deepEqual(await sent.json(), {size: 655_360, length: '655360'});

  // One that never takes a byte.
  fetching.mock.mockImplementation(async (_url, init) => aborted(init.signal));
  await assert.rejects(watchedFetch('https://api.getaux.co/attachments/x/object-upload', {method: 'PUT', body: new Uint8Array(8), transfer: true, timeoutMs: 1, idleMs}), {name: 'TimeoutError'});

  // A download that trickles in, and one that stops after its first chunk.
  const trickle = stops => async (_url, init) => new Response(new ReadableStream({
    async start(controller) {
      init.signal.addEventListener('abort', () => controller.error(init.signal.reason), {once: true});
      for (let n = 0; n < (stops ? 1 : 10); n++) {
        controller.enqueue(new Uint8Array(1000));
        await pause(40);
      }
      if (!stops) controller.close();
    },
  }));
  fetching.mock.mockImplementation(trickle(false));
  const received = await watchedFetch('https://api.getaux.co/attachments/x/content', {transfer: true, timeoutMs: 1, idleMs});
  assert.equal((await received.arrayBuffer()).byteLength, 10_000);
  fetching.mock.mockImplementation(trickle(true));
  const stalled = await watchedFetch('https://api.getaux.co/attachments/x/content', {transfer: true, timeoutMs: 1, idleMs});
  await assert.rejects(stalled.arrayBuffer(), {name: 'TimeoutError'});
});

test('an upload sent as a stream carries the length the service reserved, to a real server', async () => {
  const {createServer} = await import('node:http');
  const server = createServer((request, response) => {
    let size = 0;
    request.on('data', chunk => size += chunk.length).on('end', () => response.end(JSON.stringify({length: request.headers['content-length'] ?? null, chunked: request.headers['transfer-encoding'] ?? null, size})));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const answer = await watchedFetch(`http://127.0.0.1:${server.address().port}/attachments/x/object-upload`, {method: 'PUT', body: new Uint8Array(300_000), transfer: true, timeoutMs: 1});
    assert.deepEqual(await answer.json(), {length: '300000', chunked: null, size: 300_000});
  } finally {
    server.close();
  }
});
