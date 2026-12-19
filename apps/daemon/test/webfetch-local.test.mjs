import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {after, test} from 'node:test';

const {createWebFetchTool, isDaemonHelpAddress, WEBFETCH_HEADERS} = await import('../src/tools/web.ts');
const {createDownloadTool} = await import('../src/tools/download.ts');
const {isLocalAddress} = await import('../src/tools/websearch.ts');
const {DEFAULT_HEADERS} = await import('../src/tools/helpers.ts');

// The daemon's fetch is undici's own (http-client.ts), and webfetch's checked pool is that undici's: a test here asks as
// the product does, whatever undici this Node carries for its built-in fetch.
const builtInFetch = globalThis.fetch;
globalThis.fetch = (await import('undici')).fetch;
const servers = [];
after(() => { globalThis.fetch = builtInFetch; for (const server of servers) server.close(); });
async function serve(handler) {
  const hits = [], server = createServer((request, response) => {
    if (request.headers['user-agent'] !== DEFAULT_HEADERS['User-Agent']) return void response.writeHead(404).end();
    hits.push(request.url);
    handler(request, response);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  return {hits, port: server.address().port, url: `http://127.0.0.1:${server.address().port}`};
}
const page = (request, response) => { response.setHeader('content-type', 'text/plain'); response.end('only this Mac can read this'); };
const fetching = (context, url) => createWebFetchTool({taskDir: '.', permitUrl() {}, ...context}).execute('call', {url});
const REFUSED = /^Error: webfetch does not read addresses on this Mac or its local network/;


test('the daemon’s exact static channel guides are the only loopback addresses webfetch may read', () => {
  for (const [text, allowed] of [
    ['http://127.0.0.1:21520/help/channels-slack.md', true],
    ['http://127.0.0.1:21520/help/channels-grok-bot.md', true],
    ['http://127.0.0.1:21520/help/channels-slack.md?x=1', false],
    ['http://127.0.0.1:21520/help/channels-slack.md#x', false],
    ['http://127.0.0.1:21520/help/../help/channels-slack.md', true],
    ['http://127.0.0.1:21520/help/channels-slack.md/..', false],
    ['http://127.0.0.1:21520/help/other.md', false],
    ['http://127.0.0.1:21520/help/channels-slack.exe', false],
    ['http://127.0.0.1:21520/other/channels-slack.md', false],
    ['http://localhost:21520/help/channels-slack.md', false],
    ['http://127.0.0.1:21521/help/channels-slack.md', false],
    ['http://user:pass@127.0.0.1:21520/help/channels-slack.md', false],
    ['https://127.0.0.1:21520/help/channels-slack.md', false],
  ]) assert.equal(isDaemonHelpAddress(new URL(text)), allowed, text);
  assert.equal(isDaemonHelpAddress(new URL('http://127.0.0.1:21999/help/channels-slack.md'), 21999), true);
  assert.equal(isDaemonHelpAddress(new URL('http://127.0.0.1:21520/help/channels-slack.md'), 21999), false);
});

test('an address on this Mac or its network is refused before any request', async () => {
  const local = await serve(page);
  for (const url of [local.url, `http://localhost:${local.port}/`, `http://[::1]:${local.port}/`, `http://0.0.0.0:${local.port}/`, `http://2130706433:${local.port}/`, `http://127.1:${local.port}/`,
    `http://aux.localhost:${local.port}/`, 'http://10.0.0.1/', 'http://172.16.0.1/', 'http://192.168.1.1/', 'http://[fe80::1]/', 'http://[fd00::1]/',
    'http://[::ffff:127.0.0.1]/', 'http://router/', 'http://printer.local/', 'http://100.101.102.103/'])
    await assert.rejects(fetching({}, url), REFUSED, url);
  assert.deepEqual(local.hits, []);
});

test('a chat that admits this Mac\'s network reads the person\'s own servers: by address, by name and after a redirect', async () => {
  const local = await serve(page), admitted = [];
  const context = {permitLocal: async url => { admitted.push(url.host); }, lookup: async () => [{address: '127.0.0.1', family: 4}]};
  for (const url of [`${local.url}/a`, `http://localhost:${local.port}/b`, `http://devbox.local:${local.port}/c`])
    assert.match((await fetching(context, url)).content[0].text, /only this Mac can read this$/, url);
  assert.deepEqual(local.hits, ['/a', '/b', '/c']);
  assert.deepEqual(admitted, [`127.0.0.1:${local.port}`, `localhost:${local.port}`, `devbox.local:${local.port}`]);
  // Refused by the chat (Auto, the person said no): nothing is asked of the server.
  await assert.rejects(fetching({permitLocal: async () => { throw new Error('Permission denied: the user did not allow webfetch.'); }}, `${local.url}/d`), /did not allow/);
  assert.deepEqual(local.hits, ['/a', '/b', '/c']);
});

test('a cloud metadata address and Aux\'s own ports follow the chat\'s access like any local address (Alex, 2026-11-27: "Drop the block"); a name that rebinds is refused at connect', async () => {
  // Without an admission they are refused as any address on this Mac's network is, and nothing is asked of them.
  for (const url of ['http://169.254.169.254/latest/meta-data/', 'http://[fd00:ec2::254]/', 'http://metadata.google.internal/computeMetadata/v1/', 'http://100.100.100.200/'])
    await assert.rejects(fetching({}, url), REFUSED, url);
  // With one (Read only, Full access, or Auto after its yes) the chat reads them: here a server standing in on Aux's own port.
  const own = await serve(page), admitted = [];
  assert.match((await fetching({permitLocal: async url => { admitted.push(url.host); }, daemonPort: own.port}, `${own.url}/trpc/x`)).content[0].text, /only this Mac can read this$/);
  assert.deepEqual([admitted, own.hits], [[`127.0.0.1:${own.port}`], ['/trpc/x']]);
  // A name admitted as public at its hop that answers with a local address when the connection is made is refused there.
  const secret = await serve(page);
  let answers = 0;
  const flip = {local: url => url.hostname !== 'flip.example' && isLocalAddress(url), lookup: async () => answers++ ? [{address: '127.0.0.1', family: 4}] : [{address: '93.184.216.34', family: 4}]};
  await assert.rejects(fetching(flip, `http://flip.example:${secret.port}/`));
  assert.deepEqual(secret.hits, []);
});

test('a redirect to a local address is refused, and a name that resolves to one, on the first hop and on a later one', async () => {
  const secret = await serve(page);
  const first = await serve((request, response) => { response.writeHead(302, {location: request.url === '/name' ? `http://rebound.example:${secret.port}/` : `${secret.url}/secret`}); response.end(); });
  // The test's own first hop stands for a public page; everything else is checked as it is in the product.
  const context = {local: url => url.port !== String(first.port) && isLocalAddress(url), lookup: async () => [{address: '127.0.0.1', family: 4}]};
  await assert.rejects(fetching(context, `${first.url}/literal`), REFUSED);
  await assert.rejects(fetching(context, `${first.url}/name`), REFUSED);
  await assert.rejects(fetching(context, `http://rebound.example:${secret.port}/`), REFUSED);
  await assert.rejects(fetching({...context, lookup: async () => [{address: '93.184.216.34', family: 4}, {address: 'fd00::7', family: 6}]}, `http://rebound.example:${secret.port}/`), REFUSED, 'one local answer among several');
  assert.deepEqual([first.hits, secret.hits], [['/literal', '/name'], []]);
});

test('other addresses are read through the checked connections, by name too', async () => {
  const site = await serve(page), context = {local: () => false, lookup: async () => [{address: '127.0.0.1', family: 4}]};
  for (const url of [`${site.url}/a`, `http://named.example:${site.port}/b`]) assert.match((await fetching(context, url)).content[0].text, /only this Mac can read this$/);
  assert.deepEqual(site.hits, ['/a', '/b']);
});

test('a body past 5 MB is saved whole to the chat’s tmp and its head returned, not refused (un-nerf, 2026-11-27)', async () => {
  const {mkdtempSync, readFileSync, rmSync} = await import('node:fs'), os = await import('node:os'), path = await import('node:path');
  const taskDir = mkdtempSync(path.join(os.tmpdir(), 'aux-webfetch-big-'));
  try {
    const big = 'line of a large log\n'.repeat(400_000), site = await serve((request, response) => { response.setHeader('content-type', 'text/plain'); response.end(big); });
    const result = await createWebFetchTool({taskDir, permitUrl() {}, local: () => false, lookup: async () => [{address: '127.0.0.1', family: 4}]}).execute('call', {url: `${site.url}/big.log`});
    const saved = result.details.saved;
    assert.match(result.content[0].text, /This response is 8000000 bytes, too long to read here: the whole of it is saved to .*big\.log/);
    assert.equal(readFileSync(saved, 'utf8'), big);
    assert.ok(result.content[0].text.length < 70 * 1024, 'only its head is in the result');
  } finally {
    rmSync(taskDir, {recursive: true, force: true});
  }
});

test('a page behind a bot check is read in the chat\'s browser; one still waiting for a person says so, and a chat with no browser says why', async () => {
  const challenge = await serve((request, response) => {
    response.writeHead(403, {'content-type': 'text/html', server: 'cloudflare', 'cf-ray': '1'});
    response.end('<html><head><title>Just a moment...</title></head><body><script src="/cdn-cgi/challenge-platform/x"></script></body></html>');
  });
  const admitAll = {permitLocal: async () => {}};
  const asked = [];
  const passed = await fetching({...admitAll, readInBrowser: async url => (asked.push(url), {url, html: '<html><head><title>Mac Studio M5 Ultra</title></head><body><article><h1>Mac Studio M5 Ultra</h1><p>512 GB of unified memory.</p></article></body></html>', challenge: false})}, challenge.url);
  assert.deepEqual(asked, [challenge.url]);
  assert.match(passed.content[0].text, /512 GB of unified memory/);
  // The plain fetch's 403 is not the page's answer once the browser has shown it.
  assert.doesNotMatch(passed.content[0].text, /HTTP 403/);
  assert.match(passed.content[0].text, /Read in the browser/);
  const waiting = await fetching({...admitAll, readInBrowser: async url => ({url, html: '', challenge: true, shown: true})}, challenge.url).then(() => '', error => error.message);
  assert.match(waiting, /wants a person to pass its check; it is open in front of the user now/);
  const none = await fetching(admitAll, challenge.url).then(() => '', error => error.message);
  assert.match(none, /this chat has no browser to read it in/);
});

test('HTTP 204 / null response.body finishes cleanly without throwing TypeError or leaking an FD', async () => {
  const {mkdtempSync, rmSync} = await import('node:fs'), os = await import('node:os'), path = await import('node:path');
  const taskDir = mkdtempSync(path.join(os.tmpdir(), 'aux-webfetch-204-'));
  try {
    const empty = await serve((_request, response) => { response.writeHead(204); response.end(); });
    const result = await fetching({taskDir, permitLocal: async () => {}}, `${empty.url}/no-content`);
    assert.match(result.content[0].text, /File size: 0 bytes/);
  } finally {
    rmSync(taskDir, {recursive: true, force: true});
  }
});

test('a stale GET socket retries before headers once, TLS failures and cancelled reads do not', async t => {
  let code = 'ECONNRESET';
  const calls = t.mock.method(globalThis, 'fetch', async (_url, init) => {
    if (code === 'cancel') {
      await Promise.resolve();
      stop.abort();
      init.signal.throwIfAborted();
    }
    if (code === 'ok') return new Response('ok');
    const failure = code;
    if (code === 'ECONNRESET') code = 'ok';
    throw new TypeError('fetch failed', {cause: Object.assign(new Error(), {code: failure})});
  });
  const stop = new AbortController();
  const tool = createWebFetchTool({taskDir: '.', permitUrl() {}, permitLocal() {}});
  t.after(() => tool.close());
  const read = () => tool.execute('call', {url: 'https://127.0.0.1/path'}, stop.signal);
  assert.match((await read()).content[0].text, /ok/);
  assert.equal(calls.mock.callCount(), 2);
  code = 'UND_ERR_SOCKET';
  await assert.rejects(read(), /127.0.0.1 \(UND_ERR_SOCKET\)/);
  assert.equal(calls.mock.callCount(), 4);
  code = 'CERT_HAS_EXPIRED';
  await assert.rejects(read(), /CERT_HAS_EXPIRED/);
  assert.equal(calls.mock.callCount(), 5);
  code = 'cancel';
  await assert.rejects(read(), {name: 'AbortError'});
  assert.equal(calls.mock.callCount(), 6);
});

test('only an explicit web read deadline starts a timer and it remains live until the read ends', async t => {
  const parent = new AbortController();
  const tool = createWebFetchTool({taskDir: '.', permitUrl() {}, permitLocal() {}});
  t.after(() => tool.close());
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    if (init.signal === parent.signal) return new Response('ok');
    init.signal.throwIfAborted();
    await new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), {once: true}));
  });
  const url = 'https://127.0.0.1/';
  assert.match((await tool.execute('call', {url}, parent.signal)).content[0].text, /ok/);
  await assert.rejects(tool.execute('call', {url, timeout: 0.01}, parent.signal), {name: 'TimeoutError'});
  assert.equal(parent.signal.aborted, false);
});

test('webfetch negotiates Markdown via Accept while download keeps DEFAULT_HEADERS untouched', async () => {
  const {mkdtempSync, readFileSync, rmSync} = await import('node:fs'), os = await import('node:os'), path = await import('node:path');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'aux-webfetch-accept-'));
  try {
    const accepts = [];
    const site = await serve((request, response) => {
      accepts.push([request.url, request.headers.accept]);
      if (request.url === '/docs') {
        if ((request.headers.accept ?? '').includes('text/markdown')) {
          response.writeHead(200, {'content-type': 'text/markdown; charset=utf-8'});
          response.end('---\ntitle: "Docs Guide"\n---\n\n# Ignored\n\nSee [API](https://ex.test/api?utm_source=x&id=2) and ![img](https://ex.test/a.png?fbclid=1).\n');
          return;
        }
        response.writeHead(200, {'content-type': 'text/html; charset=utf-8'});
        response.end('<html><body><main><h1>HTML</h1></main></body></html>');
        return;
      }
      response.writeHead(200, {'content-type': 'application/octet-stream'});
      response.end('file-bytes');
    });
    const permitLocal = async () => {};
    const fetched = await fetching({taskDir: dir, permitLocal}, `${site.url}/docs`);
    assert.equal(fetched.details.title, 'Docs Guide');
    assert.equal(fetched.details.sources[0].title, 'Docs Guide');
    assert.match(fetched.content[0].text, /See \[API\]\(https:\/\/ex\.test\/api\?id=2\) and !\[img\]\(https:\/\/ex\.test\/a\.png\)\./);
    const downloader = createDownloadTool(
      {cwd: dir, taskDir: dir, memoryDir: dir, permitDirectory: async directory => directory},
      {taskDir: dir, permitUrl() {}, permitLocal},
    );
    try {
      const downloaded = await downloader.execute('call', {url: `${site.url}/asset.bin`, directory: dir});
      assert.equal(readFileSync(downloaded.details.saved, 'utf8'), 'file-bytes');
    } finally {
      await downloader.close();
    }
    assert.deepEqual(accepts, [
      ['/docs', WEBFETCH_HEADERS.Accept],
      ['/asset.bin', DEFAULT_HEADERS.Accept],
    ]);
    assert.match(WEBFETCH_HEADERS.Accept, /^text\/markdown,/);
    assert.doesNotMatch(DEFAULT_HEADERS.Accept, /text\/markdown/);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('webfetch reads text/markdown and text/x-markdown inline with heading titles, and still downloads attachment dispositions', async () => {
  const {mkdtempSync, readFileSync, rmSync} = await import('node:fs'), os = await import('node:os'), path = await import('node:path');
  const taskDir = mkdtempSync(path.join(os.tmpdir(), 'aux-webfetch-md-'));
  try {
    const site = await serve((request, response) => {
      if (request.url === '/x.md') {
        response.writeHead(200, {'content-type': 'text/x-markdown; charset=utf-8'});
        response.end('```sh\n# not a heading\n```\n\n# C# Guide ###\n\nRead [more](https://ex.test/p?gclid=abc&tab=1).\n');
        return;
      }
      if (request.url === '/hr.md') {
        response.writeHead(200, {'content-type': 'text/markdown; charset=utf-8'});
        response.end('---\n\n# Rule Title\n\n---\n');
        return;
      }
      response.writeHead(200, {
        'content-type': 'text/markdown; charset=utf-8',
        'content-disposition': 'attachment; filename="notes.md"',
      });
      response.end('# Attached Notes\n');
    });
    const permitLocal = async () => {};
    const inline = await fetching({taskDir, permitLocal}, `${site.url}/x.md`);
    assert.equal(inline.details.title, 'C# Guide');
    assert.equal(inline.details.sources[0].title, 'C# Guide');
    assert.match(inline.content[0].text, /# C# Guide ###/);
    assert.match(inline.content[0].text, /\[more\]\(https:\/\/ex\.test\/p\?tab=1\)/);
    assert.doesNotMatch(inline.content[0].text, /Downloaded to:/);

    const ruled = await fetching({taskDir, permitLocal}, `${site.url}/hr.md`);
    assert.equal(ruled.details.title, 'Rule Title');

    const attached = await fetching({taskDir, permitLocal}, `${site.url}/download.md`);
    assert.match(attached.content[0].text, /Downloaded to: .*notes\.md/);
    assert.match(attached.content[0].text, /MIME type: text\/markdown/);
    assert.equal(attached.details.title, 'notes.md');
    const savedPath = attached.content[0].text.match(/Downloaded to: (.+)/)[1];
    assert.equal(readFileSync(savedPath, 'utf8'), '# Attached Notes\n');
  } finally {
    rmSync(taskDir, {recursive: true, force: true});
  }
});

test('webfetch retries once with DEFAULT_HEADERS when a strict server answers 406 Not Acceptable', async () => {
  const seen = [];
  const site = await serve((request, response) => {
    seen.push([request.url, request.headers.accept]);
    if (request.url === '/strict' && (request.headers.accept ?? '').includes('text/markdown')) {
      response.writeHead(406, {'content-type': 'text/plain'});
      response.end('Not Acceptable');
      return;
    }
    if (request.url === '/always-406') {
      response.writeHead(406, {'content-type': 'text/plain'});
      response.end('Still Not Acceptable');
      return;
    }
    response.writeHead(200, {'content-type': 'text/html; charset=utf-8'});
    response.end('<html><head><title>Strict Page</title></head><body><main><h1>Strict Page</h1><p>HTML fallback worked cleanly.</p></main></body></html>');
  });
  const permitLocal = async () => {};
  const recovered = await fetching({permitLocal}, `${site.url}/strict`);
  assert.equal(recovered.details.title, 'Strict Page');
  assert.match(recovered.content[0].text, /HTML fallback worked cleanly\./);
  assert.doesNotMatch(recovered.content[0].text, /HTTP 406/);

  const persistent = await fetching({permitLocal}, `${site.url}/always-406`);
  assert.match(persistent.content[0].text, /HTTP 406/);
  assert.match(persistent.content[0].text, /Still Not Acceptable/);

  assert.deepEqual(seen, [
    ['/strict', WEBFETCH_HEADERS.Accept],
    ['/strict', DEFAULT_HEADERS.Accept],
    ['/always-406', WEBFETCH_HEADERS.Accept],
    ['/always-406', DEFAULT_HEADERS.Accept],
  ]);
});
