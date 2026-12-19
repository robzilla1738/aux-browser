import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { RemoteError, connectLink, newIdentity } from './client.mjs';
import { deltas, extractReadable, fakeAnswer } from './browse.mjs';
import { startLinkServer } from './link-server.mjs';
import { parseInvitation } from './protocol.mjs';

describe('readable text', () => {
  it('keeps the article and drops scripts, styles and page chrome', () => {
    const page = extractReadable(`<!doctype html><html><head><title> Tea &amp; Health </title>
      <meta property="og:site_name" content="Leaf Weekly"><meta content='Ann Lee' name='author'>
      <style>body { color: red }</style><script>var tracking = 1;</script></head>
      <body><nav>Home | About</nav><header>Subscribe</header>
      <article><h1>Tea &amp; health</h1><p>Green   tea has&nbsp;catechins.</p><!-- hidden --><p>It&#39;s brewed at 80&#x00B0;C.</p></article>
      <footer>© Leaf</footer></body></html>`);
    assert.equal(page.title, 'Tea & Health');
    assert.equal(page.siteName, 'Leaf Weekly');
    assert.equal(page.byline, 'Ann Lee');
    assert.equal(page.text, 'Tea & health\n\nGreen tea has catechins.\n\nIt\'s brewed at 80°C.');
  });

  it('caps long pages', () => {
    const page = extractReadable(`<p>${'word '.repeat(20_000)}</p>`, 100);
    assert.ok(page.text.length <= 101);
    assert.ok(page.text.endsWith('…'));
  });

  it('splits the answer into deltas that rebuild it', () => {
    const answer = fakeAnswer('green tea');
    assert.equal(deltas(answer).join(''), answer);
    for (const n of [1, 2, 3, 4]) assert.ok(answer.includes(`[${n}]`));
    assert.ok(!answer.includes('[5]'));
  });
});

describe('browse and page.read', () => {
  let server;
  let web;
  let webURL;
  let link;
  let stateDir;

  before(async () => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aux-link-browse-'));
    server = await startLinkServer({
      port: 0, host: '127.0.0.1', stateDir, bonjour: false, log: () => {},
      browsePacing: { min: 1, max: 3, delta: 0 }, pageReadTimeoutMs: 2000,
    });
    web = http.createServer((request, response) => {
      if (request.url === '/old') {
        response.writeHead(301, { location: '/article' });
        return response.end();
      }
      if (request.url === '/slow') return setTimeout(() => response.end('late'), 5000);
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end('<html><head><title>Local article</title><script>secret()</script></head><body><nav>Menu</nav><p>Real text from the page.</p></body></html>');
    });
    await new Promise((resolve) => web.listen(0, '127.0.0.1', resolve));
    webURL = `http://127.0.0.1:${web.address().port}`;

    const invite = parseInvitation(server.newInvitation());
    link = await connectLink({ port: server.port, mode: 'pair', identity: newIdentity('Browse Phone'), macPublicKey: invite.publicKey, secret: invite.secret });
  });

  after(async () => {
    link.close();
    web.closeAllConnections();
    await new Promise((resolve) => web.close(resolve));
    await server.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  it('advertises browse and page.read', () => {
    assert.ok(link.welcome.capabilities.includes('browse'));
    assert.ok(link.welcome.capabilities.includes('page.read'));
  });

  it('runs a browse from searching to done', async () => {
    const { runID } = await link.request('browse.start', { query: 'Is green tea good for you?', spaceID: 'space-research' });
    const events = [];
    for (;;) {
      const { data } = await link.nextEvent((e) => e.event === 'browse.event' && e.data.runID === runID);
      events.push(data);
      if (data.type === 'done' || data.type === 'failed') break;
    }
    const types = events.map((e) => e.type);
    assert.equal(types[0], 'searching');
    assert.equal(types.at(-1), 'done');
    assert.ok(types.indexOf('writing') > types.lastIndexOf('source'));
    assert.ok(types.indexOf('delta') > types.indexOf('writing'));

    const sources = events.filter((e) => e.type === 'source').map((e) => e.source);
    const states = (id) => sources.filter((s) => s.id === id).map((s) => s.state);
    for (const id of [1, 2, 3, 4]) assert.deepEqual(states(id), ['waiting', 'reading', 'read']);
    assert.deepEqual(states(5), ['waiting', 'reading', 'skipped']);
    for (const source of sources) assert.doesNotThrow(() => new URL(source.url));

    const answer = events.filter((e) => e.type === 'delta').map((e) => e.text).join('');
    assert.match(answer, /^## Is Green Tea Good For You/);
    for (const n of [1, 2, 3, 4]) assert.ok(answer.includes(`[${n}]`));
  });

  it('cancels a browse with done and nothing after it', async () => {
    const { runID } = await link.request('browse.start', { query: 'tea' });
    const forRun = (e) => e.event === 'browse.event' && e.data.runID === runID;
    await link.nextEvent((e) => forRun(e) && e.data.type === 'searching');
    assert.deepEqual(await link.request('browse.cancel', { runID }), {});
    for (;;) {
      const { data } = await link.nextEvent(forRun);
      if (data.type === 'done') break;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    await assert.rejects(link.nextEvent(forRun, 50), /timed out/);
    await assert.rejects(link.request('browse.cancel', { runID }), (e) => e instanceof RemoteError && e.code === 'not_found');
  });

  it('validates browse.start', async () => {
    await assert.rejects(link.request('browse.start', { query: '  ' }), (e) => e.code === 'bad_request');
    await assert.rejects(link.request('browse.start', { query: 'tea', spaceID: 'nope' }), (e) => e.code === 'not_found');
  });

  it('reads a page through redirects', async () => {
    const page = await link.request('page.read', { url: `${webURL}/old` });
    assert.equal(page.url, `${webURL}/article`);
    assert.equal(page.title, 'Local article');
    assert.equal(page.text, 'Real text from the page.');
  });

  it('falls back to a fixture when the page fails to load', async () => {
    const down = await link.request('page.read', { url: 'http://127.0.0.1:1/' });
    assert.equal(down.url, 'http://127.0.0.1:1/');
    assert.match(down.title, /dev server fixture/);
    assert.match(down.text, /couldn't load/);

    const slow = await link.request('page.read', { url: `${webURL}/slow` });
    assert.match(slow.text, /longer than/);
  });

  it('only reads http and https pages', async () => {
    await assert.rejects(link.request('page.read', { url: 'file:///etc/hosts' }), (e) => e.code === 'bad_request');
    await assert.rejects(link.request('page.read', {}), (e) => e.code === 'bad_request');
  });
});
