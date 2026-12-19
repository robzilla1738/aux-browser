import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {test} from 'node:test';
import {holdFetchUntilHttp1} from '../src/http-client.ts';

test('outbound fetch uses the patched HTTP/1 client, including native Request inputs and cancellation', async () => {
  const dispatcher = Symbol.for('undici.globalDispatcher.2'), original = globalThis.fetch;
  let usedBuiltin = false;
  globalThis.fetch = (...args) => (usedBuiltin = true, original(...args));
  const server = createServer(async (request, response) => {
    if (request.url === '/broken') {
      response.writeHead(200, {'Content-Encoding': 'gzip, gzip, gzip, gzip, gzip, gzip', 'Content-Length': '10'});
      response.flushHeaders();
      response.socket.end();
      return;
    }
    let body = '';
    for await (const chunk of request) body += chunk;
    response.end(request.method === 'POST' ? body : 'ok');
  }).listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  try {
    const install = holdFetchUntilHttp1();
    assert.notEqual(globalThis.fetch, original, 'held until the pool is in place');
    const url = `http://127.0.0.1:${server.address().port}/`;
    assert.equal(await (await fetch(url)).text(), 'ok');
    await install();
    assert.equal(await (await fetch(new Request(url, {method: 'POST', body: 'kept'}))).text(), 'kept');
    // A form made with the global FormData goes as multipart, files with their names (a chat's /feedback, the profile
    // picture), never as the text "[object FormData]".
    const form = new FormData();
    form.set('category', 'bug');
    form.set('message', 'I don’t like the logo');
    form.append('file', new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], {type: 'image/png'}), 'shot.png');
    const echoed = await (await fetch(url, {method: 'POST', body: form})).text();
    assert.match(echoed, /^--/, 'a multipart body');
    assert.match(echoed, /name="category"\r\n\r\nbug/);
    assert.match(echoed, /name="message"\r\n\r\nI don’t like the logo/);
    assert.match(echoed, /name="file"; filename="shot.png"/);
    await assert.rejects(fetch(url, {signal: AbortSignal.abort()}), {name: 'AbortError'});
    await assert.rejects(fetch(`${url}broken`), /fetch failed/);
    assert.equal(await (await fetch(url)).text(), 'ok', 'a refused malformed response leaves the client running');
    assert.equal(usedBuiltin, false, 'the bundled Node parser must never handle outbound responses');
    const agent = globalThis[dispatcher];
    assert.equal(agent?.constructor.name, 'Agent');
    assert.equal(agent[Object.getOwnPropertySymbols(agent).find(symbol => symbol.description === 'options')]?.allowH2, false);
  } finally {
    globalThis.fetch = original;
    server.close();
  }
});
