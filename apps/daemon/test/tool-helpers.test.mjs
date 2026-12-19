import assert from 'node:assert/strict';

import {existsSync, readFileSync} from 'node:fs';

import path from 'node:path';

import {Readable} from 'node:stream';

import {after, test} from 'node:test';

import {createTwoFilesPatch} from '../node_modules/diff/libesm/index.js';

import {REPO, loadBundle, tempHome} from './helpers.mjs';

const t = await (await loadBundle()).loadTools();

const made = tempHome('aux-daemon-tool-helpers-');

after(made.remove);

const SHAPES = {getContentDispositionFilename: 1, getUrlFilename: 1, getMimeType: 1, sanitizeDownloadFilename: 1, getHeader: 2, readResponseBody: 1, isCloudflareChallenge: 2, normalizeDefuddleMarkdownOutput: 2,
  generateCitationSource: 1, buildWebSearchToolResult: 1, ensureSessionTmpDir: 1, sessionTmpDir: 1, timeoutScope: 1, blockedSleepReason: 2, resolveTimeoutMs: 1, detectLineEnding: 1, normalizeToLF: 1,
  restoreLineEndings: 2, stripBom: 1, countChangedDiffLines: 1, getFirstChangedLine: 1, plural: 2, parseInterval: 1, formatInterval: 1, formatClock: 1, parseSkillFrontmatterValue: 2};

test('responses, citations and the readable Markdown tidied', async () => {
  assert.equal(t.getHeader({headers: {'content-type': 'text/html', 'set-cookie': ['a', 'b']}}, 'Content-Type'), 'text/html');
  assert.equal(t.getHeader({headers: {'set-cookie': ['a', 'b']}}, 'set-cookie'), 'a, b');
  assert.equal(t.getHeader({headers: new Headers({'X-One': '1'})}, 'x-one'), '1');
  assert.equal(new TextDecoder().decode(await t.readResponseBody(Readable.from([Buffer.from('he'), 'llo']))), 'hello');
  await assert.rejects(t.readResponseBody(Readable.from([Buffer.alloc(5 * 1024 * 1024), Buffer.alloc(1)])), /Response too large \(exceeds 5MB limit\)/);
  const challenge = '<html><head><title>Just a moment...</title></head><body><script src="/cdn-cgi/challenge-platform/x"></script></body></html>';
  assert.deepEqual([t.isCloudflareChallenge(challenge, {statusCode: 403, headers: {server: 'cloudflare'}}), t.isCloudflareChallenge(challenge, {statusCode: 200, headers: {server: 'cloudflare'}}),
    t.isCloudflareChallenge('<p>Forbidden</p>', {statusCode: 403, headers: {server: 'cloudflare'}})], [true, false, false]);
  assert.equal(t.normalizeDefuddleMarkdownOutput('[a](https://ex.com/p?q=1#h "Title") [b](https://other.com/x \'T\') ![i](https://ex.com/i.png) [c](/rel)', 'https://ex.com/page'),
    '[a](/p?q=1#h) [b](https://other.com/x) ![i](/i.png) [c](/rel)');
  const source = t.generateCitationSource({url: 'https://ex.com', title: 'Ex'}), other = t.generateCitationSource({url: 'https://ex.com'});
  assert.deepEqual([Object.keys(source), source.id === other.id, Object.keys(other)], [['id', 'url', 'title'], false, ['id', 'url']]);
  const search = t.buildWebSearchToolResult({session_id: 's1', results: [{url: 'https://a.com', title: 'A', publish_date: '2026', excerpts: ['one', 'two']}, {url: 'https://b.com', title: 'B', publish_date: null, excerpts: []}]});
  assert.deepEqual(search.result.results.map(item => [item.url, item.publish_date, item.excerpts.length]), [['https://a.com', '2026', 2], ['https://b.com', null, 0]]);
  assert.deepEqual(search.details.sources.map(item => [item.id === search.result.results[search.details.sources.indexOf(item)].source_id, item.excerpt, item.date]), [[true, 'one', '2026'], [true, undefined, undefined]]);
  const folder = t.ensureSessionTmpDir(made.home);
  assert.deepEqual([folder, existsSync(folder), t.sessionTmpDir(made.home, 'workflows', 'wf-1')], [path.join(made.home, 'tmp'), true, path.join(made.home, 'tmp/workflows/wf-1')]);
  const parent = new AbortController();
  {
    using scope = t.timeoutScope({timeoutMs: 3_600_000, parentSignal: parent.signal});
    parent.abort(new Error('stopped'));
    assert.equal(scope.signal.reason.message, 'stopped');
  }
  const timed = t.timeoutScope({timeoutMs: 1});
  await new Promise(resolve => timed.signal.addEventListener('abort', resolve, {once: true}));
  assert.equal(timed.signal.reason.name, 'TimeoutError');
});

test('edit_file\'s diff counts, a skill file\'s front matter, automation intervals', () => {
  const diff = createTwoFilesPatch('a', 'a', 'one\ntwo\nthree\nfour\n', 'one\nTWO\nthree\nfour\nfive\n');
  assert.deepEqual([t.countChangedDiffLines(diff), t.getFirstChangedLine(diff), t.getFirstChangedLine(createTwoFilesPatch('a', 'a', 'x\n', 'x\n'))], [{linesAdded: 2, linesDeleted: 1}, 2, undefined]);
  assert.equal(t.blockedSleepReason('sleep 90', 'Poll instead.'), 'A sleep of 25 seconds or more is not run. Poll instead.');
  assert.deepEqual(['name', 'icon', 'missing'].map(key => t.parseSkillFrontmatterValue('---\nname: "Sheets"\nicon: table\n---\nBody', key)), ['Sheets', 'table', undefined]);
  assert.equal(t.parseSkillFrontmatterValue('name: no front matter', 'name'), undefined);
  assert.deepEqual(['30m', '1h30m', '2 hours 15 minutes', '1.5h', '7d', 'soon', '30', '', '5 fortnights'].map(t.parseInterval),
    [1_800_000, 5_400_000, 8_100_000, 5_400_000, 604_800_000, undefined, undefined, undefined, undefined]);
  assert.deepEqual([60_000, 5_400_000, 604_800_000, 30_000].map(t.formatInterval), ['1m', '1h 30m', '7d', '30s']);
  assert.deepEqual([t.plural(1, 'run'), t.plural(3, 'run')], ['1 run', '3 runs']);
  assert.match(t.formatClock(new Date(2026, 0, 1, 15, 5)), /^3:05\sPM$/);
});

test('webfetch drops click-tracking parameters from a page\'s links and keeps everything else', async () => {
  const {withoutTracking} = await import('../src/tools/web.ts');
  const page = [
    '[source](https://example.com/a?utm_source=x&utm_medium=y&id=7#top) and ![chart](/img/c.png?fbclid=abc)',
    '[plain](https://example.com/b?q=frost&page=2) [none](/c) [bad](/d?%E0%A4%A=1&gclid=z)',
  ].join('\n');
  assert.equal(withoutTracking(page), [
    '[source](https://example.com/a?id=7#top) and ![chart](/img/c.png)',
    '[plain](https://example.com/b?q=frost&page=2) [none](/c) [bad](/d?%E0%A4%A=1)',
  ].join('\n'));
  assert.equal(withoutTracking('no links here'), 'no links here');
});

test('signed-in fetch checks each destination before reading its own cookies, and refuses an unbound chat', async () => {
  const {createWebFetchTool} = await import('../src/tools/web.ts');
  const {createServer} = await import('node:http');
  const {randomUUID} = await import('node:crypto');
  const seen = [], admitted = [];
  const serve = async handler => {
    const route = `/${randomUUID()}`, server = createServer((req, res) => req.url === route ? (seen.push(req.headers.cookie), handler(req, res)) : res.writeHead(404).end());
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return {server, url: 'http://127.0.0.1:' + server.address().port + route};
  };
  // The daemon's fetch is undici's own (http-client.ts), which webfetch's checked pool belongs to; this Node's built-in one may be another undici's.
  const builtInFetch = globalThis.fetch;
  globalThis.fetch = (await import('undici')).fetch;
  const final = await serve((req, res) => { res.setHeader('content-type', 'text/plain'); res.end('signed-in page'); });
  const first = await serve((req, res) => { res.writeHead(302, {location: final.url}); res.end(); });
  try {
    // The servers are this test's own: webfetch's refusal of local addresses is webfetch-local.test.mjs's.
    const context = {taskDir: '.', permitUrl: url => { admitted.push(url); }, local: () => false};
    const input = {url: first.url, useCookies: true};
    await assert.rejects(createWebFetchTool(context).execute('tool', input), /This chat sends no cookies: it has no browser here, or an unpaired channel sender started it\./);
    // Plain http: the cookies go only over https, so none are read or sent, and the result says so (N4).
    const plainly = await createWebFetchTool({...context, cookiesFor: () => assert.fail('no cookies are read for plain http')}).execute('tool', input);
    assert.match(plainly.content[0].text, /^\[Aux\] Sent without the user’s cookies to 127\.0\.0\.1:\d+, 127\.0\.0\.1:\d+: they go only over https, or to a host on your own network\.$/m);
    assert.match(plainly.content[0].text, /signed-in page/);
    assert.deepEqual(seen, [undefined, undefined]);
  } finally { globalThis.fetch = builtInFetch; first.server.close(); final.server.close(); }
});

test('signed-in fetch reads each https hop\'s own cookies just before it, marks a hop a cross-site redirect reached, and never returns them', async () => {
  const {createWebFetchTool} = await import('../src/tools/web.ts');
  // Each hop is an https address, answered here without a network: the fetch is the daemon's own, so it is replaced.
  const hops = {'https://a.example/start': 'https://a.example/next', 'https://a.example/next': 'https://b.example/end'}, sent = [], asked = [];
  const builtInFetch = globalThis.fetch;
  globalThis.fetch = async (target, init) => {
    sent.push([String(target), new Headers(init.headers).get('cookie')]);
    const next = hops[String(target)];
    return next ? new Response(null, {status: 302, headers: {location: next}}) : new Response('signed-in page', {headers: {'content-type': 'text/plain'}});
  };
  try {
    const answer = await createWebFetchTool({taskDir: '.', permitUrl: () => {}, local: () => false, cookiesFor: (url, {crossSite, toolCallId}) => {
      asked.push([url, crossSite, toolCallId]);
      return `S=${new URL(url).hostname}-secret`;
    }}).execute('call-7', {url: 'https://a.example/start', useCookies: true});
    assert.deepEqual(asked, [['https://a.example/start', false, 'call-7'], ['https://a.example/next', false, 'call-7'], ['https://b.example/end', true, 'call-7']]);
    assert.deepEqual(sent, [['https://a.example/start', 'S=a.example-secret'], ['https://a.example/next', 'S=a.example-secret'], ['https://b.example/end', 'S=b.example-secret']]);
    assert.ok(!JSON.stringify(answer).includes('-secret'), 'no cookie value reaches the model');
  } finally { globalThis.fetch = builtInFetch; }
});

test('each hosting tenant is a cookie site of its own: a redirect from one github.io or vercel.app tenant to another is cross-site', async () => {
  const {siteOf} = await import('../src/tools/websearch.ts');
  const site = url => siteOf(new URL(url));
  assert.notEqual(site('https://alice.github.io/a'), site('https://bob.github.io/b'));
  assert.equal(site('https://docs.alice.github.io/'), site('https://alice.github.io/'));
  assert.notEqual(site('https://alice.vercel.app/'), site('https://bob.vercel.app/'));
  assert.equal(site('https://www.example.co.uk/'), site('https://shop.example.co.uk/'));
  const {createWebFetchTool} = await import('../src/tools/web.ts');
  const builtInFetch = globalThis.fetch, asked = [];
  globalThis.fetch = async target => String(target) === 'https://alice.github.io/start'
    ? new Response(null, {status: 302, headers: {location: 'https://bob.github.io/end'}}) : new Response('page', {headers: {'content-type': 'text/plain'}});
  try {
    await createWebFetchTool({taskDir: '.', permitUrl: () => {}, local: () => false, cookiesFor: (url, {crossSite}) => (asked.push([url, crossSite]), '')})
      .execute('call', {url: 'https://alice.github.io/start', useCookies: true});
    assert.deepEqual(asked, [['https://alice.github.io/start', false], ['https://bob.github.io/end', true]]);
  } finally { globalThis.fetch = builtInFetch; }
});

