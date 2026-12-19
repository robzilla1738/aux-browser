import assert from 'node:assert/strict';
import {after, test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';

const server = await startTestDaemon();
after(() => server.close());
const REFUSED = {error: {code: 'FORBIDDEN', message: 'Local provider CLI connections only.'}};

test('4a: an Origin, a Sec-Fetch-Site or a Host other than this daemon\'s loopback is refused', async () => {
  const cases = [
    ['an Origin, even a trusted local one', {headers: {origin: `http://127.0.0.1:${server.port}`}}],
    ['an Origin of a web page', {headers: {origin: 'https://example.com'}}],
    ['Sec-Fetch-Site: same-origin', {headers: {'sec-fetch-site': 'same-origin'}}],
    ['Sec-Fetch-Site: none', {headers: {'sec-fetch-site': 'none'}}],
    ['a Host that is not loopback', {host: 'example.com'}],
    ['a loopback Host on another port', {host: '127.0.0.1:9'}],
    ['a Host that only starts like localhost', {host: `localhost.evil.test:${server.port}`}],
  ];
  for (const [label, options] of cases) for (const method of ['GET', 'POST']) {
    const reply = await server.ask(method, '/mcp/v1/tools', options);
    assert.deepEqual([reply.status, reply.body], [403, REFUSED], `${method} with ${label}`);
  }
});

test('4a: with none of them the provider-CLI layer answers, without the daemon\'s token', async () => {
  for (const host of [undefined, `127.0.0.1:${server.port}`, 'localhost', `[::1]:${server.port}`]) {
    const reply = await server.ask('POST', '/mcp/v1/tools', {...host ? {host} : {}, headers: {'content-type': 'application/json'}, body: JSON.stringify({jsonrpc: '2.0', id: 1, method: 'tools/list'})});
    assert.deepEqual([reply.status, reply.body], [401, {error: {code: 'UNAUTHORIZED', message: 'Missing or invalid turn token.'}}], `admitted with Host ${host ?? '(default)'}: the layer's own refusal`);
  }
  // A path beside the endpoint is not 4a's: it goes on to the daemon's token check.
  const beside = await server.ask('GET', '/mcp/v1');
  assert.deepEqual([beside.status, beside.body.error.message], [401, 'Missing or invalid daemon Authorization.']);
});
