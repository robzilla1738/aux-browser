import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createNetwork, harOf, OFF} from '../src/browse/network.ts';

function events() {
  const listeners = new Set();
  return {emit: event => listeners.forEach(listener => listener(event)), subscribe: listener => (listeners.add(listener), () => listeners.delete(listener)), get count() { return listeners.size; }};
}
const request = (sessionId, id, url, extra = {}) => ({sessionId, method: 'Network.requestWillBeSent', params: {requestId: id, type: 'Fetch', timestamp: 10, wallTime: 1767240000,
  request: {method: 'POST', url, headers: {Authorization: 'Bearer secret', 'Content-Type': 'application/json', Cookie: 'sid=1'}, postData: '{"q":1}'}, ...extra}});

test('entries: refused before a start, then the page\'s own requests with their status, size and time', () => {
  const page = {targetId: 'T1', sessionId: 'S1'}, bus = events(), network = createNetwork({currentPage: () => page, subscribe: bus.subscribe});
  assert.throws(() => network.entries(), {message: OFF});
  assert.deepEqual(network.start(), {capturing: true});
  bus.emit(request('S1', 'r1', 'https://api.test/search?q=1'));
  bus.emit(request('S2', 'r9', 'https://other.test/'));
  bus.emit({sessionId: 'S1', method: 'Network.responseReceived', params: {requestId: 'r1', type: 'Fetch', response: {status: 200, statusText: 'OK', mimeType: 'application/json', headers: {'Set-Cookie': 'a=b'}}}});
  bus.emit({sessionId: 'S1', method: 'Network.loadingFinished', params: {requestId: 'r1', encodedDataLength: 512, timestamp: 10.25}});
  bus.emit(request('S1', 'r2', 'https://api.test/fail'));
  bus.emit({sessionId: 'S1', method: 'Network.loadingFailed', params: {requestId: 'r2', errorText: 'net::ERR_FAILED', timestamp: 10.1}});
  assert.deepEqual(network.entries(), [{requestId: 'r1', method: 'POST', url: 'https://api.test/search?q=1', type: 'Fetch', status: 200, mimeType: 'application/json', size: 512, ms: 250},
    {requestId: 'r2', method: 'POST', url: 'https://api.test/fail', type: 'Fetch', status: 0, mimeType: '', size: 0, ms: 100, failed: 'net::ERR_FAILED'}]);
  for (let index = 0; index < 100_010; index++) bus.emit(request('S1', `n${index}`, `https://api.test/${index}`));
  assert.equal(network.entries().length, 100_000, 'the newest 100,000');
  assert.equal(network.entries()[0].url, 'https://api.test/10');
});

test('responseBody uses only a request recorded in the selected page session', async () => {
  const bus = events(), calls = [];
  const makePage = (targetId, sessionId) => ({targetId, sessionId, async send(method, params) {
    calls.push({method, params, sessionId});
    return {body: sessionId === 'S1' ? 'aGVsbG8=' : 'hello', base64Encoded: sessionId === 'S1'};
  }});
  const first = makePage('T1', 'S1'), other = makePage('T2', 'S2');
  const network = createNetwork({currentPage: () => first, subscribe: bus.subscribe});
  network.start();
  network.start(other);
  bus.emit(request('S1', 'r1', 'https://api.test/first'));
  bus.emit(request('S2', 'r2', 'https://api.test/other'));
  await assert.rejects(network.responseBody('r2'), /Choose a requestId/);
  await assert.rejects(network.responseBody('r1', makePage('T1', 'S3')), {message: OFF});
  assert.deepEqual(await network.responseBody(network.entries()[0].requestId), {body: 'aGVsbG8=', base64Encoded: true});
  assert.deepEqual(await network.responseBody('r2', other), {body: 'hello', base64Encoded: false});
  assert.deepEqual(calls, [
    {method: 'Network.getResponseBody', params: {requestId: 'r1'}, sessionId: 'S1'},
    {method: 'Network.getResponseBody', params: {requestId: 'r2'}, sessionId: 'S2'},
  ]);
  first.sessionId = 'S4';
  await assert.rejects(network.responseBody('r1'), {message: OFF});
  network.start();
  assert.deepEqual(network.entries(), []);
  assert.deepEqual(await network.stop(), {capturing: false, requests: 0});
});

test('stop with a path saves a HAR 1.2 file (creator Aux, every header and cookie kept, the wire\'s when known); the page closing ends the capture', async () => {
  const page = {targetId: 'T1', sessionId: 'S1'}, bus = events(), saved = [];
  const network = createNetwork({currentPage: () => page, subscribe: bus.subscribe, save: async (path, bytes) => saved.push([path, JSON.parse(Buffer.from(bytes).toString())])});
  network.start();
  bus.emit(request('S1', 'r1', 'https://api.test/x'));
  // The wire's headers may come before their request's event, and the response's before its own.
  bus.emit({sessionId: 'S1', method: 'Network.requestWillBeSentExtraInfo', params: {requestId: 'r2', headers: {authorization: 'Bearer secret', 'content-type': 'text/plain', cookie: 'sid=2; theme=dark=1'}}});
  bus.emit(request('S1', 'r2', 'https://api.test/y'));
  bus.emit({sessionId: 'S1', method: 'Network.responseReceivedExtraInfo', params: {requestId: 'r2', headers: {'set-cookie': 'sid=3; Path=/; Domain=api.test; Expires=Wed, 01 Jan 2031 00:00:00 GMT; HttpOnly; Secure\nlang=en'}}});
  bus.emit({sessionId: 'S1', method: 'Network.responseReceived', params: {requestId: 'r2', response: {status: 200, headers: {'Content-Type': 'text/html'}}}});
  assert.deepEqual(await network.stop(undefined, 'run.har'), {capturing: false, requests: 2, path: 'run.har'});
  const [[path, har]] = saved, [entry, wire] = har.log.entries;
  assert.deepEqual([path, har.log.version, har.log.creator.name], ['run.har', '1.2', 'Aux']);
  assert.deepEqual(entry.request.headers, [{name: 'Authorization', value: 'Bearer secret'}, {name: 'Content-Type', value: 'application/json'}, {name: 'Cookie', value: 'sid=1'}]);
  assert.deepEqual([entry.request.cookies, entry.response.cookies, entry.request.postData.text], [[{name: 'sid', value: '1'}], [], '{"q":1}']);
  assert.deepEqual(wire.request.headers.map(item => item.name), ['authorization', 'content-type', 'cookie'], 'the wire\'s headers, the browser\'s own cookie among them');
  assert.deepEqual([wire.request.cookies, wire.request.postData.mimeType], [[{name: 'sid', value: '2'}, {name: 'theme', value: 'dark=1'}], 'text/plain']);
  assert.deepEqual(wire.response.cookies, [{name: 'sid', value: '3', path: '/', domain: 'api.test', expires: '2031-01-01T00:00:00.000Z', httpOnly: true, secure: true}, {name: 'lang', value: 'en'}]);
  assert.equal(bus.count, 0, 'no capture left, so nothing listens');
  network.start();
  bus.emit({sessionId: 'S1', method: 'Target.detachedFromTarget', params: {sessionId: 'child-frame'}});
  bus.emit(request('S1', 'r2', 'https://api.test/after-frame'));
  assert.equal(network.entries().length, 1, 'a child frame detaching does not end the page capture');
  bus.emit({sessionId: 'S1', method: 'Target.detachedFromTarget', params: {}});
  assert.throws(() => network.entries(), {message: OFF}, 'the page closing ended it');
  const plain = createNetwork({currentPage: () => page, subscribe: bus.subscribe});
  plain.start();
  await assert.rejects(plain.stop(undefined, 'x.har'), /cannot save a HAR file/);
  assert.equal(harOf([]).log.entries.length, 0);
});
