import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {after, beforeEach, test} from 'node:test';
import {clearWebSearchCache, consentNeeded, createBrowserFetch, createWebSearchTool, isLocalAddress, NO_BROWSER, parseGoogleResults} from '../src/tools/websearch.ts';
import {closeRenderedSearches, HISTORY_AGAIN_MS, readRenderedPage, readRenderedSearch} from '../src/tools/rendered-search.ts';

const asked = [];
let mode = 'ok';
const block = (rpos, url, title, snippet) => `<div data-rpos="${rpos}"><a href="${url}"><h3>${title}</h3><cite>${new URL(url, 'https://x.test').hostname}</cite></a><div><span>${snippet}</span></div></div>`;
let open = 0, mostOpen = 0;
const pinged = new Set();
const TOKENS = {ta: 'https://a.test/page', ta2: 'https://a.test/page', tb: 'https://b.test/', tg: 'https://www.google.com/search?q=x'};
const server = createServer(async (request, response) => {
  const url = new URL(request.url, 'http://local'), query = url.searchParams.get('q');
  if (mode === 'slow' && url.pathname === '/search') {
    mostOpen = Math.max(mostOpen, ++open);
    await new Promise(resolve => setTimeout(resolve, 80));
    open--;
    mode = 'slow';
  }
  if (url.pathname === '/' && !url.search) return void response.writeHead(404).end();
  asked.push({path: url.pathname, query, cookie: request.headers.cookie ?? '', agent: request.headers['user-agent'] ?? '', token: request.headers['x-subscription-token'] ?? '', fetchMode: request.headers['sec-fetch-mode'] ?? '',
    method: request.method, referer: request.headers.referer ?? '', site: request.headers['sec-fetch-site'] ?? '', user: request.headers['sec-fetch-user'] ?? '', pingTo: request.headers['ping-to'] ?? '', link: url.searchParams.get('url')});
  // Google's <a ping> beacon (POST /url?sa=t&url=<token>): the click it announces.
  if (request.method === 'POST' && url.pathname === '/url') { pinged.add(url.searchParams.get('url')); response.writeHead(204); return response.end(); }
  // The live /goto as a click reaches it: a redirect only when it is asked as a same-origin navigation from Google's page,
  // after its beacon; otherwise Google's "Redirect Notice" page (one outside link) or a page with none of its own.
  const clickToken = url.searchParams.get('url') ?? '';
  if (url.pathname === '/goto' && /^(click|notice|bare)\d/.test(clickToken)) {
    const asClick = request.headers.referer === `http://${request.headers.host}/` && request.headers['sec-fetch-site'] === 'same-origin' && pinged.has(clickToken);
    if (clickToken.startsWith('click') && asClick) { response.writeHead(302, {location: `https://${clickToken}.test/page`}); return response.end(); }
    response.writeHead(200, {'content-type': 'text/html; charset=UTF-8'});
    return response.end(clickToken.startsWith('notice') ? `<html><body><h1>Redirect Notice</h1><p>The page you were on is trying to send you to <a href="https://${clickToken}.test/page">https://${clickToken}.test/page</a>.</p><a href="/search?q=x">Back</a></body></html>`
      : '<html><body>Please click <a href="https://one.test/">here</a> or <a href="https://two.test/">here</a>.</body></html>');
  }
  // Google's /goto links: the old form (?u=) redirects; the live form (?url=<token>&gsessionid=…) redirects only with the
  // browser's cookie, as a click sends it, and an unknown token is no redirect.
  if (url.pathname === '/goto' && !url.searchParams.has('url')) { response.writeHead(302, {location: 'https://target.test/landed'}); return response.end(); }
  // A /goto that leads on to the search's own /url (without q, so asked once more), to a local address, or nowhere for a while.
  const onward = {tu: `http://${request.headers.host}/url?q=https%3A%2F%2Fc.test%2F`, tn: `http://${request.headers.host}/url?sa=t&blocked=1`,
    local: 'http://127.0.0.1:9/x', priv: 'http://192.168.1.5/router', ll: 'http://[fe80::1]/x', home: 'http://printer.local/'}[url.searchParams.get('url')];
  if (url.pathname === '/goto' && onward) { response.writeHead(302, {location: onward}); return response.end(); }
  // Its answer comes long after the lookup's limit; the timer doesn't hold the test's process open once the lookup has gone.
  if (url.pathname === '/goto' && url.searchParams.get('url') === 'slow') { await new Promise(resolve => setTimeout(resolve, 6000).unref()); response.writeHead(302, {location: 'https://slow.test/'}); return response.end(); }
  if (url.pathname === '/goto' && url.searchParams.get('url') === 'limit') { response.writeHead(429); return response.end(); }
  if (url.pathname === '/goto' && url.searchParams.get('url') === 'sorry') { response.writeHead(302, {location: `http://${request.headers.host}/sorry/index?continue=x`}); return response.end(); }
  if (url.pathname === '/goto') {
    const token = url.searchParams.get('url'), target = request.headers.cookie === 'NID=abc' ? TOKENS[token] ?? (/^n\d+$/.test(token) ? `https://${token}.test/` : undefined) : undefined;
    response.writeHead(target ? 302 : 200, target ? {location: target} : {'content-type': 'text/html'});
    return response.end(target ? '' : 'Redirecting');
  }
  // An engine that takes the request and never answers.
  if (mode === 'stall') return;
  if (url.pathname === '/res/v1/web/search') {
    if (mode === 'ranked' && query === 'outage') return response.writeHead(503).end();
    if (mode === 'ranked') return response.end(JSON.stringify({web: {results: ranked(query)}}));
    response.writeHead(200, {'content-type': 'application/json'});
    return response.end(JSON.stringify({web: {results: [{url: `https://brave.test/${encodeURIComponent(query)}`, title: `Brave ${query}`, description: 'From Brave.', age: '2 days ago'}]}}));
  }
  if (url.pathname.startsWith('/sorry/')) { response.writeHead(200); return response.end('captcha'); }
  if (mode === 'sorry') { response.writeHead(302, {location: `http://${request.headers.host}/sorry/index?continue=x`}); return response.end(); }
  if (mode === 'hang') { await new Promise(resolve => setTimeout(resolve, 2000)); response.writeHead(200); return response.end('late'); }
  // Google's consent page: the redirect is where the fetch ends; consent.google.com itself is never asked.
  if (mode === 'consent') { response.writeHead(302, {location: `https://consent.google.com/ml?continue=${encodeURIComponent(url.href)}`}); return response.end(); }
  if (mode === 'empty') { response.writeHead(200); return response.end('<html><body>nothing</body></html>'); }
  if (mode === 'script') { response.writeHead(200, {'content-type': 'text/html'}); return response.end('<html><body><noscript><meta content="0;url=/httpservice/retry/enablejs?sei=x" http-equiv="refresh"></noscript></body></html>'); }
  response.writeHead(200, {'content-type': 'text/html'});
  response.end(`<html><body>${[
    block(1, `/url?q=${encodeURIComponent(`https://frost.test/${encodeURIComponent(query)}`)}&amp;sa=U`, `Frost dates: ${query}`, 'Mar 3, 2025 — The last frost comes in May.'),
    block(2, 'https://shared.test/page', 'Shared page', 'The same page for every query.'),
    block(3, `http://${request.headers.host}/goto?u=1`, 'A redirect', 'Resolved to its target.'),
  ].join('')}</body></html>`);
}).listen(0, '127.0.0.1');
await new Promise(resolve => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
after(() => server.close());
beforeEach(() => { asked.length = 0; mode = 'ok'; clearWebSearchCache(); });

const browserFetch = createBrowserFetch({
  send: async () => ({userAgent: 'AuxBrowser/1.0'}), cookiesFor: async () => 'NID=abc', permitUrl: url => { if (url.includes('blocked')) throw new Error('Permission denied: fetching it is not allowed.'); },
});
const tool = (fields = {}) => createWebSearchTool({accountId: 0, braveKey: () => undefined, browser: browserFetch, googleBase: base, braveBase: base, ...fields});
/** One search. */
const run = async (t, objective = 'last frost', queries = ['frost dates', 'Last  Frost', 'garden frost']) => {
  const result = await t.execute('call1', {objective, search_queries: queries});
  return {json: JSON.parse(result.content[0].text), details: result.details};
};

test('Google through the browser: each distinct query once, with the tab\'s cookies, the browser\'s agent and browser headers; merged to unique URLs; redirects resolved', async () => {
  const {json, details} = await run(tool());
  const searches = asked.filter(entry => entry.path === '/search');
  assert.deepEqual(searches.map(entry => entry.query).sort(), ['frost dates', 'garden frost', 'last frost'], '"Last  Frost" is the objective again');
  assert.ok(searches.every(entry => entry.cookie === 'NID=abc' && entry.agent === 'AuxBrowser/1.0' && entry.fetchMode === 'navigate'));
  const urls = json.results.map(result => result.url);
  assert.equal(urls.filter(url => url === 'https://shared.test/page').length, 1);
  assert.ok(urls.includes('https://target.test/landed'), 'the goto link resolved');
  assert.ok(urls.includes('https://frost.test/last%20frost'), 'a /url?q= link unwrapped');
  const first = json.results.find(result => result.url === 'https://frost.test/last%20frost');
  assert.deepEqual([first.publish_date, first.excerpts], ['Mar 3, 2025', ['The last frost comes in May.']]);
  assert.ok(first.source_id && details.sources.length === json.results.length);
  // What the model reads (DM-5): no search id, and no empty date or excerpts.
  assert.equal(json.session_id, undefined);
  assert.ok(json.results.every(result => result.publish_date !== null && (result.excerpts === undefined || result.excerpts.length > 0)));
  assert.ok(json.results.length <= 20, 'at most the default 20');
});

test('a cache of 5 minutes per account; incognito searches anew', async () => {
  let clock = 0;
  const cached = tool({now: () => clock});
  const searches = () => asked.filter(entry => entry.path === '/search').length;
  await run(cached);
  const first = searches();
  await run(cached);
  assert.equal(searches(), first, 'cached');
  clock = 5 * 60_000;
  await run(cached);
  assert.equal(searches(), 2 * first, 'expired');
  await run(tool({incognito: true}));
  await run(tool({incognito: true}));
  assert.equal(searches(), 4 * first, 'incognito never shares');
});

const ranked = term => Array.from({length: 20}, (_, i) => ({
  url: i === 1 ? 'https://shared.test/guide' : `https://${term}.test/${i}`,
  title: `${term} result ${i}`, snippet: 'Ranked evidence.',
}));

test('saturated objective and focused queries each contribute in order on Google and Brave', async () => {
  mode = 'ranked';
  const render = async url => ({url, challenge: false, results: ranked(new URL(url).searchParams.get('q'))});
  for (const provider of [{render}, {braveKey: () => 'fake', browser: undefined}]) {
    const search = tool(provider);
    const urls = async (queries, max_results) => JSON.parse((await search.execute('results', {
      objective: 'weather', search_queries: queries, max_results,
    })).content[0].text).results.map(item => item.url);
    const queries = ['frost', 'planting', ...provider.braveKey ? ['outage'] : []];
    assert.deepEqual(await urls(queries, 6), [
      'https://weather.test/0', 'https://frost.test/0', 'https://planting.test/0',
      'https://shared.test/guide', 'https://frost.test/2', 'https://planting.test/2',
    ]);
    assert.equal((await urls(queries, 60)).length, 58);
    assert.deepEqual(await urls(['weather'], 20), ranked('weather').map(item => item.url));
  }
});

test('a saved Brave Search key sends every query to Brave, no browser needed', async () => {
  const {json} = await run(tool({braveKey: () => 'brave-key', browser: undefined}));
  assert.ok(asked.every(entry => entry.path === '/res/v1/web/search' && entry.token === 'brave-key'));
  assert.deepEqual(json.results[0].publish_date, '2 days ago');
});

test('an engine that never answers gives up at its own limit, and the next search runs', async () => {
  for (const fields of [{}, {braveKey: () => 'brave-key', browser: undefined}]) {
    mode = 'stall';
    const started = Date.now();
    await assert.rejects(run(tool({...fields, fetchMs: 200}), 'stalled', ['a', 'b']), /(Google|Brave) Search did not answer within 0\.2 s\./);
    assert.ok(Date.now() - started < 5000, 'not the call\'s own limit');
    mode = 'ok';
    assert.ok((await run(tool(fields), 'after', ['c'])).json.results.length, 'the next search runs');
  }
});

test('the errors: no browser; a bot challenge suggests a Brave key; no results names the search page; a refused address', async () => {
  await assert.rejects(run(tool({browser: undefined})), {message: NO_BROWSER});
  mode = 'sorry';
  await assert.rejects(run(tool()), /refused as automated.*openTab.*Brave Search key/s);
  clearWebSearchCache();
  mode = 'empty';
  await assert.rejects(run(tool(), 'a b', ['a b']), {message: `Web search has no results here. Open https://www.google.com/search?q=a%20b with openTab and read the page. What happened: Google Search HTML parsing failed for "a b". Open ${base}/search?q=a+b&num=40 in the browser and inspect the page directly.`});
  const refusing = createBrowserFetch({send: async () => ({}), cookiesFor: async () => '', permitUrl: () => { throw new Error('Permission denied: fetching it is not allowed.'); }});
  await assert.rejects(refusing('https://blocked.test'), /Permission denied/);
});

test('parsing a result page: blocks in order, up to the limit', () => {
  const html = `<div data-rpos="0"><a href="/url?q=https://a.test/"><h3>A</h3></a><div><span>3 days ago — Fresh news.</span></div></div>
    <div data-rpos="1"><a href="https://b.test/"><h3>B</h3></a><div><span>Plain snippet.</span></div></div><div data-rpos="2"><a href="https://c.test/"><h3>C</h3></a></div>`;
  assert.deepEqual(parseGoogleResults(html, 2), [
    {url: 'https://a.test/', title: 'A', snippet: 'Fresh news.', publishedAtText: '3 days ago', sourceName: 'a.test'},
    {url: 'https://b.test/', title: 'B', snippet: 'Plain snippet.', sourceName: 'b.test'},
  ]);
});

test('Google is read where it renders first, once per query, with nothing fetched; a tab that shows nothing or can\'t be read falls back to the browser fetch; the rendered challenge is a refusal', async () => {
  const rendered = [];
  const render = async url => {
    rendered.push(new URL(url).searchParams.get('q'));
    return {url, challenge: false, results: [{url: `https://rendered.test/${encodeURIComponent(new URL(url).searchParams.get('q'))}`, title: 'Rendered', snippet: 'Read from the page.'}]};
  };
  const {json} = await run(tool({render}));
  assert.deepEqual(rendered.sort(), ['frost dates', 'garden frost', 'last frost']);
  assert.deepEqual(json.results.map(result => result.url).sort(), ['https://rendered.test/frost%20dates', 'https://rendered.test/garden%20frost', 'https://rendered.test/last%20frost']);
  assert.deepEqual(asked, [], 'nothing over Node\'s network: no search fetch, no redirect lookup');
  for (const fallback of [async url => ({url, challenge: false, results: []}), async () => { throw new Error('The tab could not be opened.'); }]) {
    clearWebSearchCache();
    asked.length = 0;
    const {json: fetched} = await run(tool({render: fallback}));
    assert.ok(fetched.results.some(result => result.url === 'https://shared.test/page'));
    assert.equal(asked.filter(entry => entry.path === '/search').length, 3);
  }
  clearWebSearchCache();
  await assert.rejects(run(tool({render: async url => ({url: `${base}/sorry/index`, challenge: true, results: []})})), /refused as automated/);
  clearWebSearchCache();
  mode = 'script';
  await assert.rejects(run(tool()), /has no results here/, 'without a browser to render in, the page that needs JavaScript is no results');
});

/** An agent tab whose page is Google's bot challenge; what it was asked, in order. */
const challengeHost = () => {
  const calls = [];
  return {calls,
    createAgentTab: async url => (calls.push(['create', url]), {targetId: `t${calls.filter(([kind]) => kind === 'create').length}`}),
    controlTab: async ({action, targetId}) => void calls.push([action, targetId]),
    send: async method => method === 'Runtime.evaluate' ? {result: {value: {results: [], challenge: true, consent: false, loaded: true, url: 'https://www.google.com/sorry/index?continue=x'}}}
      : method === 'Target.attachToTarget' ? {sessionId: 's'} : method === 'Page.getFrameTree' ? {frameTree: {frame: {id: 'f'}}} : method === 'Page.createIsolatedWorld' ? {executionContextId: 1} : {}};
};

test('a rendered bot check is brought to the person once a search and left open as theirs; the read returns at once, never waiting for it', async () => {
  let shows = 0;
  const once = () => shows++ === 0;
  const [first, second] = [challengeHost(), challengeHost()];
  const began = Date.now();
  const [a, b] = await Promise.all([first, second].map((host, at) => readRenderedSearch(host, `https://www.google.com/search?q=${at}`, 6, {waitMs: 60_000, pollMs: 5, showChallenge: once})));
  assert.ok(Date.now() - began < 1000, 'no wait for the person');
  assert.deepEqual([a.challenge, a.shown, b.challenge, b.shown], [true, true, true, undefined]);
  assert.deepEqual(first.calls.map(([kind]) => kind), ['create', 'open'], 'shown and left open');
  assert.deepEqual(second.calls.map(([kind]) => kind), ['create', 'close'], 'the search\'s other checks are closed');
});

test('the search says at once that the check is in front of the user; a tab that fails names its cause beside the fetch\'s', async () => {
  const shown = async (url, _signal, show) => ({url: `${base}/sorry/index`, challenge: true, shown: show(), results: []});
  await assert.rejects(run(tool({render: shown})), /refused as automated[^]*What happened: Google showed a bot check in the agent tab, now in front of the user at [^ ]+\/sorry\/index\. Retry this search once they have solved it/);
  clearWebSearchCache();
  mode = 'script';
  await assert.rejects(run(tool({render: async () => { throw new Error('The tab could not be opened.'); }}), 'q', ['q']),
    /What happened: The agent tab could not read Google \(The tab could not be opened\.\)\. Google answered the daemon's own fetch with its page that needs JavaScript/);
});

test('Google searches are not throttled: every query of a search is sent at once', async () => {
  mode = 'slow';
  mostOpen = 0;
  await run(tool());
  assert.equal(asked.filter(entry => entry.path === '/search').length, 3);
  assert.equal(mostOpen, 3);
});

const tick = (ms = 20) => new Promise(resolve => setTimeout(resolve, ms));
const page = query => new Response(`<html><body>${block(1, `https://held.test/${query}`, `Held ${query}`, 'A page.')}</body></html>`, {status: 200});
const once = query => ({objective: query, search_queries: [query, query, query]});

test('Stop ends a chat waiting for another chat\'s cached search without cancelling the original search', async () => {
  let finish;
  const cached = tool({browser: () => new Promise(resolve => { finish = () => resolve(page('shared')); })});
  const owner = cached.execute('owner', once('shared'));
  await tick();
  const stop = new AbortController(), waiting = cached.execute('waiting', once('shared'), stop.signal);
  const outcome = waiting.then(() => 'completed', error => error.name);
  await tick();
  stop.abort();
  try {
    assert.equal(await Promise.race([outcome, tick(150).then(() => 'still waiting')]), 'AbortError');
  } finally {
    finish();
    await Promise.allSettled([owner, waiting]);
  }
  assert.equal(JSON.parse((await owner).content[0].text).results[0].url, 'https://held.test/shared');
});

test('Stop reaches the search: the browser fetch, the request itself, and the rendered read are given the chat\'s signal', async () => {
  // The fetch: a stopped search ends, and the next one starts at once.
  const stops = [new AbortController(), new AbortController()];
  const hanging = (url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
  const held = stops.map((stop, at) => tool({browser: hanging}).execute(`h${at}`, once(`held ${at}`), stop.signal));
  await tick();
  for (const stop of stops) stop.abort();
  for (const one of held) await assert.rejects(one, {name: 'AbortError'});
  await tool({browser: async url => page(new URL(url).searchParams.get('q'))}).execute('next', once('next'));
  // The request: Google answering late is not waited for.
  mode = 'hang';
  const stop = new AbortController(), began = Date.now(), late = browserFetch(`${base}/search?q=late`, {signal: stop.signal});
  setTimeout(() => stop.abort(), 50);
  await assert.rejects(late);
  assert.ok(Date.now() - began < 1000, 'ended at the stop, not at Google\'s answer');
  // The rendered read: given the same signal.
  mode = 'script';
  const given = [], render = async (url, signal) => { given.push(signal); return {url, challenge: false, results: [{url: 'https://r.test/', title: 'R', snippet: 'x'}]}; };
  const own = new AbortController();
  await tool({render}).execute('r', once('rendered'), own.signal);
  assert.deepEqual(given, [own.signal]);
});

test('a rendered read stops at once when stopped, and at the daemon\'s stop; either way its tab is closed', async () => {
  const closed = [];
  const host = {
    createAgentTab: async () => ({targetId: `t${closed.length}`}),
    controlTab: async ({targetId}) => void closed.push(targetId),
    send: async method => method === 'Target.attachToTarget' ? {sessionId: 's'} : method === 'Page.getFrameTree' ? {frameTree: {frame: {id: 'f'}}}
      : method === 'Page.createIsolatedWorld' ? {executionContextId: 1} : method === 'Runtime.evaluate' ? {result: {value: {results: [], challenge: false, consent: false, loaded: false, url: 'https://www.google.com/search?q=x'}}} : {},
  };
  const stop = new AbortController(), began = Date.now(), reading = readRenderedSearch(host, 'https://www.google.com/search?q=x', 6, {waitMs: 5000, pollMs: 1000, signal: stop.signal});
  await tick(50);
  stop.abort();
  await assert.rejects(reading, {name: 'AbortError'});
  assert.ok(Date.now() - began < 500);
  assert.deepEqual(closed, ['t0']);
  const quitting = readRenderedSearch(host, 'https://www.google.com/search?q=y', 6, {waitMs: 5000, pollMs: 1000});
  await tick(50);
  await closeRenderedSearches();
  await assert.rejects(quitting, {name: 'AbortError'});
  assert.deepEqual(closed, ['t0', 't1']);
});

test('a fetched result is a web address only: javascript:, data:, file: and an app\'s scheme are not results', () => {
  const html = ['javascript:alert(1)', `/url?q=${encodeURIComponent('javascript:alert(1)')}`, 'data:text/html,hi', `/url?url=${encodeURIComponent('file:///etc/passwd')}`, 'aux://settings', '/url?q=https://kept.test/']
    .map((href, at) => `<div data-rpos="${at}"><a href="${href}"><h3>R${at}</h3></a><div><span>s</span></div></div>`).join('');
  assert.deepEqual(parseGoogleResults(html, 10).map(result => result.url), ['https://kept.test/']);
});

test('Google\'s consent page is its own reason, from the fetch (never loaded) or from the rendered page', async () => {
  const search = `${base}/search?q=need+consent&num=40`;
  mode = 'consent';
  await assert.rejects(run(tool(), 'need consent', ['need consent', 'need consent', 'need consent']), {message: consentNeeded(search)});
  assert.ok(asked.every(entry => entry.path === '/search'));
  clearWebSearchCache();
  mode = 'script';
  const render = async () => ({url: 'https://consent.google.com/ml?continue=x', challenge: false, consent: true, results: []});
  await assert.rejects(run(tool({render}), 'need consent', ['need consent', 'need consent', 'need consent']), {message: consentNeeded(search)});
});

test('Google\'s /goto links become the pages they name, asked with the browser\'s cookie and never followed; one page is one source; a link that leads nowhere, or to Google, is dropped', async () => {
  mode = 'script';
  const links = ['ta', 'ta2', 'tb', 'unknown', 'tg', 'tu'].map(token => ({url: `${base}/goto?url=${token}&gsessionid=s1`, title: `Result ${token}`, snippet: 'x'}));
  const {json} = await run(tool({render: async url => ({url, challenge: false, results: links})}), 'goto', ['goto', 'goto', 'goto']);
  assert.deepEqual(json.results.map(result => result.url), ['https://a.test/page', 'https://b.test/', 'https://c.test/']);
  assert.ok(json.results.every(result => !/google|127\.0\.0\.1/.test(result.url)));
  const gotos = asked.filter(entry => entry.path === '/goto');
  assert.equal(gotos.length, 6);
  assert.ok(gotos.every(entry => entry.cookie === 'NID=abc' && entry.agent === 'AuxBrowser/1.0'), 'asked as the browser asks');
  assert.equal(asked.filter(entry => entry.path === '/page').length, 0, 'the pages themselves are not loaded');
});

test('a rendered read leaves the browser\'s history as it was: only the addresses its tab showed go, after it ends, when stopped, at the daemon\'s stop, when it fails, and once more later; the person\'s own visits stay', async t => {
  // The reads' polls, the history recheck 1.5 s on and the stop's wait for it run on the mocked clock: `later` moves it and
  // lets what each timer started finish (none of it waits on anything else), so the browser's late visit at 300 ms still
  // comes between the first look and the second.
  t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: Date.now()});
  const later = async (ms = 0) => {
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  };
  const history = [];
  const visit = url => history.push({url, visitTime: Date.now()});
  history.push({url: 'https://news.test/', visitTime: Date.now() - 60_000});
  /** A tab that goes on to Google's refresh (sei=…) and is recorded once more after it has gone; `reads` false: it never has results. */
  const host = ({reads = true, attaches = true} = {}) => {
    let shown = [];
    return {
      createAgentTab: async url => {
        visit(url);
        if (attaches) {
          shown = [url, `${url}&sei=abc`, `${url}&sei=late`];
          visit(shown[1]);
          setTimeout(() => visit(shown[2]), 300);
        }
        return {targetId: 't'};
      },
      controlTab: async () => {},
      send: async method => {
        if (method === 'Target.attachToTarget' && !attaches) throw new Error('attach failed');
        if (method === 'Page.getNavigationHistory') return {entries: shown.map(url => ({url}))};
        if (method === 'Runtime.evaluate') return reads ? {result: {value: {results: [{url: 'https://r.test/', title: 'R', snippet: 'x'}], challenge: false, consent: false, loaded: true, url: shown[1]}}} : {};
        return method === 'Target.attachToTarget' ? {sessionId: 's'} : method === 'Page.getFrameTree' ? {frameTree: {frame: {id: 'f'}}} : method === 'Page.createIsolatedWorld' ? {executionContextId: 1} : {};
      },
      extensionApi: async (method, [given]) => {
        if (method === 'chrome.history.getVisits') return history.filter(item => item.url === given.url).map(({visitTime}) => ({visitTime}));
        if (method === 'chrome.history.deleteUrl') for (let at = history.length - 1; at >= 0; at--) if (history[at].url === given.url) history.splice(at, 1);
      },
    };
  };
  const urls = () => history.map(item => item.url).sort(), settle = () => later(HISTORY_AGAIN_MS + 400);
  // The person searches the same words themselves while the read runs: another address, untouched.
  const own = 'https://www.google.com/search?q=done&oq=done&sourceid=chrome';
  setTimeout(() => visit(own), 5);
  const kept = [...urls(), own].sort();
  await readRenderedSearch(host(), 'https://www.google.com/search?q=done', 6, {waitMs: 2000, pollMs: 10});
  await settle();
  assert.deepEqual(urls(), kept, 'after a read, the late visit too; the person\'s own search kept');
  const stop = new AbortController(), stopped = readRenderedSearch(host({reads: false}), 'https://www.google.com/search?q=stopped', 6, {waitMs: 5000, pollMs: 500, signal: stop.signal});
  await later(50);
  stop.abort();
  await assert.rejects(stopped, {name: 'AbortError'});
  await settle();
  assert.deepEqual(urls(), kept, 'after a stop');
  const quitting = readRenderedSearch(host({reads: false}), 'https://www.google.com/search?q=quit', 6, {waitMs: 5000, pollMs: 500});
  await later(50);
  // The stop ends the read at once, then waits out its recheck: the clock is moved to when that is due.
  const closing = closeRenderedSearches();
  await later();
  await later(HISTORY_AGAIN_MS);
  await closing;
  await assert.rejects(quitting);
  await settle();
  assert.deepEqual(urls(), kept, 'after the daemon\'s stop');
  // A tab that couldn't be attached showed only the address it was opened at.
  await assert.rejects(readRenderedSearch(host({attaches: false}), 'https://www.google.com/search?q=failed', 6), /attach failed/);
  await settle();
  assert.deepEqual(urls(), kept, 'after a failure');
  // The person had searched this exact address themselves: their visits stay (the read's sei=… ones go).
  const theirs = 'https://www.google.com/search?q=theirs';
  history.push({url: theirs, visitTime: Date.now() - 120_000});
  await readRenderedSearch(host(), theirs, 6, {waitMs: 2000, pollMs: 10});
  await settle();
  assert.deepEqual(urls(), [...kept, theirs, theirs].sort());
});

test('a result on someone else\'s google-named host is an ordinary source, never asked as a redirect; a /url without q is asked through the browser\'s network check; a lookup past its time, or one that ends at a local address, is dropped', async () => {
  mode = 'script';
  const link = token => ({url: `${base}/goto?url=${token}&gsessionid=s1`, title: token, snippet: 'x'});
  const search = (results, query, fields = {}) => run(tool({render: async url => ({url, challenge: false, results}), ...fields}), query, [query, query, query]);
  const first = await search([{url: 'https://google.evil.test/goto?url=ta&gsessionid=s1', title: 'Evil', snippet: 'x'}, {url: 'https://google.github.io/styleguide/', title: 'Style', snippet: 'x'},
    link('tu'), link('tn'), link('tb')], 'evil');
  assert.deepEqual(first.json.results.map(result => result.url), ['https://google.evil.test/goto?url=ta&gsessionid=s1', 'https://google.github.io/styleguide/', 'https://c.test/', 'https://b.test/']);
  assert.ok(!asked.some(entry => entry.path === '/url'), 'the /url without q went through the network check, which refused it; nothing else was asked there');
  clearWebSearchCache();
  const began = Date.now();
  // A lookup's limit is 4 s (LOOKUP_MS); here 300 ms, still far short of the slow lookup's 6 s answer.
  const timed = await search([link('slow'), {url: 'https://direct.test/', title: 'Direct', snippet: 'x'}], 'timeout', {lookupMs: 300});
  assert.deepEqual(timed.json.results.map(result => result.url), ['https://direct.test/']);
  assert.equal(timed.details.auxLookups.timedOut, 1);
  assert.ok(Date.now() - began < 5900, `the admitted slow lookup was dropped at its limit (${Date.now() - began} ms)`);
  clearWebSearchCache();
  const second = await search([...['local', 'priv', 'll', 'home'].map(link), {url: 'https://b.test/', title: 'Direct', snippet: 'x'}], 'local');
  assert.deepEqual(second.json.results.map(result => result.url), ['https://b.test/'], 'loopback, private, link-local and .local addresses dropped');
});

test('the /goto lookups: exactly as many as the sources still missing; Google\'s first refusal ends them, keeping what was resolved, or giving the refusal as the reason', async () => {
  mode = 'script';
  const link = token => ({url: `${base}/goto?url=${token}&gsessionid=s1`, title: `Result ${token}`, snippet: 'x'});
  const search = (tokens, query) => run(tool({render: async url => ({url, challenge: false, results: tokens.map(link)})}), query, [query, query, query]);
  // Two queries of six links each, to 12 pages, asked for 10: ten sources, ten lookups.
  const queries = ['frost one', 'frost one', 'frost one'], number = url => ['frost one', 'frost'].indexOf(new URL(url).searchParams.get('q'));
  const sixEach = tool({render: async url => ({url, challenge: false, results: Array.from({length: 6}, (_, at) => link(`n${number(url) * 6 + at}`))})});
  const json = JSON.parse((await sixEach.execute('c', {objective: 'frost', search_queries: queries, max_results: 10})).content[0].text);
  assert.equal(json.results.length, 10);
  assert.equal(asked.filter(entry => entry.path === '/goto').length, 10, 'no lookup past the tenth source');
  // By default all twelve are sources: the model is given 20 unless it asks.
  asked.length = 0;
  clearWebSearchCache();
  assert.equal((await run(sixEach, 'frost', queries)).json.results.length, 12);
  // A refusal in the first lookups: those already asked are kept, nothing after is asked.
  asked.length = 0;
  clearWebSearchCache();
  const stopped = await search(['ta', 'limit', 'tb', 'n20', 'n21'], 'refused');
  const lookups = asked.filter(entry => entry.path === '/goto');
  assert.deepEqual(stopped.json.results.map(result => result.url), ['https://a.test/page', ...lookups.some(entry => entry.link === 'tb') ? ['https://b.test/'] : []]);
  assert.ok(lookups.length >= 2 && lookups.length <= 3 && lookups.every(entry => ['ta', 'limit', 'tb'].includes(entry.link)), 'the refusal stops queued lookups; already requested answers are kept');
  // Refused with nothing resolved: the search's reason is the refusal; a challenge redirect counts the same.
  for (const refusal of ['limit', 'sorry']) {
    clearWebSearchCache();
    await assert.rejects(search([refusal, 'unknown', 'unknown2', 'n32'], `refused ${refusal}`), /refused as automated/);
  }
});

test('a /goto lookup is asked as a click asks it: the link\'s ping beacon first, then a same-origin navigation from Google\'s page; a Redirect Notice page gives its one link; the counts say how each result went', async () => {
  mode = 'script';
  pinged.clear();
  const link = token => ({url: `${base}/goto?url=${token}&gsessionid=s1`, ping: `${base}/url?sa=t&source=web&url=${token}&ved=v1`, title: token, snippet: 'x'});
  const results = [link('click1'), link('click2'), link('notice1'), link('bare1'), {url: 'https://direct.test/', title: 'Direct', snippet: 'x'}];
  const tool_ = tool({render: async url => ({url, challenge: false, results})});
  const ran = await tool_.execute('c', {objective: 'click', search_queries: ['click', 'click', 'click']});
  const json = JSON.parse(ran.content[0].text);
  assert.deepEqual(json.results.map(result => result.url), ['https://click1.test/page', 'https://click2.test/page', 'https://notice1.test/page', 'https://direct.test/']);
  assert.deepEqual(ran.details.auxLookups, {direct: 1, redirect: 2, notice: 1, page: 1, refused: 0, timedOut: 0, failed: 0, dropped: 1});
  for (const token of ['click1', 'click2', 'notice1', 'bare1']) {
    const beacon = asked.findIndex(entry => entry.method === 'POST' && entry.path === '/url' && entry.link === token), lookup = asked.findIndex(entry => entry.path === '/goto' && entry.link === token);
    assert.ok(beacon >= 0 && beacon < lookup, `${token}: the beacon before the lookup`);
    assert.deepEqual([asked[beacon].pingTo, asked[beacon].fetchMode, asked[beacon].user], [`${base}/goto?url=${token}&gsessionid=s1`, 'no-cors', ''], `${token}: as Chrome's <a ping>`);
    assert.deepEqual([asked[lookup].referer, asked[lookup].site, asked[lookup].fetchMode, asked[lookup].cookie], [`${base}/`, 'same-origin', 'navigate', 'NID=abc'], `${token}: a same-origin navigation with the tab's cookie`);
  }
  assert.ok(!asked.some(entry => entry.path === '/page'), 'no page itself was loaded');
});

test('Google\'s own pages are known with a trailing dot too; a local address is known in every spelling the parser gives', async () => {
  mode = 'script';
  const results = ['https://www.google.com./search?q=x', 'https://google.com./', 'https://kept.test/'].map(url => ({url, title: url, snippet: 'x'}));
  const {json} = await run(tool({render: async url => ({url, challenge: false, results})}), 'dots', ['dots', 'dots', 'dots']);
  assert.deepEqual(json.results.map(result => result.url), ['https://kept.test/']);
  const local = ['http://2130706433/', 'http://0x7f000001/', 'http://0177.0.0.1/', 'http://localhost./', 'http://intranet/', 'http://[::7f00:1]/', 'http://[64:ff9b::7f00:1]/', 'http://[ff02::1]/',
    'http://224.0.0.1/', 'http://198.18.0.1/', 'http://192.0.2.10/', 'http://printer.lan/', 'http://nas.home.arpa/', 'http://db.internal/'];
  assert.deepEqual(local.filter(url => !isLocalAddress(new URL(url))), [], 'all local');
  assert.deepEqual(['https://example.com/', 'http://8.8.8.8/', 'http://[2606:4700::1111]/', 'https://www.almanac.com./'].filter(url => isLocalAddress(new URL(url))), [], 'none local');
});

test('the daemon\'s stop runs a waiting history recheck when it is due rather than losing it, so a visit recorded after the tab went is still taken', async () => {
  const history = [], url = 'https://www.google.com/search?q=quitting';
  const host = {
    createAgentTab: async () => {
      history.push({url, visitTime: Date.now()});
      setTimeout(() => history.push({url: `${url}&sei=late`, visitTime: Date.now()}), 150);
      return {targetId: 't'};
    },
    controlTab: async () => {},
    send: async method => method === 'Target.attachToTarget' ? {sessionId: 's'} : method === 'Page.getNavigationHistory' ? {entries: [{url}, {url: `${url}&sei=late`}]}
      : method === 'Page.getFrameTree' ? {frameTree: {frame: {id: 'f'}}} : method === 'Page.createIsolatedWorld' ? {executionContextId: 1}
        : method === 'Runtime.evaluate' ? {result: {value: {results: [{url: 'https://r.test/', title: 'R', snippet: 'x'}], challenge: false, consent: false, loaded: true, url}}} : {},
    extensionApi: async (method, [given]) => {
      if (method === 'chrome.history.getVisits') return history.filter(item => item.url === given.url).map(({visitTime}) => ({visitTime}));
      if (method === 'chrome.history.deleteUrl') for (let at = history.length - 1; at >= 0; at--) if (history[at].url === given.url) history.splice(at, 1);
    },
  };
  await readRenderedSearch(host, url, 6, {waitMs: 2000, pollMs: 10});
  await tick(250);
  assert.equal(history.length, 1, 'the late visit, recorded after the first look');
  const stopping = Date.now();
  await closeRenderedSearches();
  assert.deepEqual(history, [], 'taken at the stop');
  assert.ok(Date.now() - stopping <= HISTORY_AGAIN_MS + 100, 'the stop waited no longer than the recheck\'s own time');
});

test('the same search in two isolated browser profiles reads each profile once', async () => {
  const calls = [];
  const profile = name => tool({profileId: name, browser: async () => {
    calls.push(name);
    return new Response('<div data-rpos="1"><a href="https://garden.example/"><h3>' + name + '</h3></a></div>');
  }});
  for (const name of ['Garden A', 'Garden B', 'Garden A']) {
    const answer = await profile(name).execute('read', {objective: 'basil', search_queries: ['basil', 'basil', 'basil']});
    assert.equal(JSON.parse(answer.content[0].text).results[0].title, name);
  }
  assert.deepEqual(calls, ['Garden A', 'Garden B']);
});

test('a page read in the browser comes back once it passes its check; every address it went through is the chat\'s to read', async () => {
  const pageHost = (landed, history) => {
    const closed = [];
    let polls = 0;
    return {closed,
      createAgentTab: async () => ({targetId: 't1'}),
      controlTab: async ({action, targetId}) => void closed.push([action, targetId]),
      send: async (method, params) => method === 'Target.attachToTarget' ? {sessionId: 's'} : method === 'Page.getFrameTree' ? {frameTree: {frame: {id: 'f'}}}
        : method === 'Page.createIsolatedWorld' ? {executionContextId: 1} : method === 'Page.getNavigationHistory' ? {entries: history.map(url => ({url}))}
          // The check, then the page with its HTML, in the read that finds it ready.
          : method === 'Runtime.evaluate' ? {result: {value: polls++ === 0 ? {url: landed, loaded: true, challenge: true} : {url: landed, loaded: true, challenge: false, html: '<html><body>signed-in page</body></html>'}}} : {}};
  };
  const passed = await readRenderedPage(pageHost('https://a.example/post', ['https://a.example/post']), 'https://a.example/post', {pollMs: 1, permit: () => {}});
  assert.deepEqual(passed, {url: 'https://a.example/post', html: '<html><body>signed-in page</body></html>', challenge: false});
  // A redirect to a site the chat's rules keep it from reading: refused, nothing read, the tab closed.
  const host = pageHost('https://b.example/inbox', ['https://a.example/post', 'https://b.example/inbox']);
  await assert.rejects(readRenderedPage(host, 'https://a.example/post', {pollMs: 1, permit: url => { if (url.startsWith('https://b.example')) throw new Error('This chat may not read b.example in the browser.'); }}),
    /may not read b\.example/);
  assert.deepEqual(host.closed, [['close', 't1']]);
});
