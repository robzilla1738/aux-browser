import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import {decodeText, feedDriver, findFeeds, parseFeed} from '../src/live-folders/feed.ts';
import {MAX_BODY} from '../src/live-folders/http.ts';
import {FetchError} from '../src/live-folders/source.ts';

const RSS = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:content="http://purl.org/rss/1.0/modules/content/">
  <channel>
    <title><![CDATA[Notes &amp; <b>News</b>]]></title>
    <link>https://example.com/</link>
    <ttl>60</ttl>
    <atom:link href="https://example.com/feed" rel="self" type="application/rss+xml"/>
    <item>
      <title><![CDATA[First <em>post</em>]]></title>
      <link>https://example.com/1</link>
      <guid isPermaLink="false">tag:example.com,2026:1</guid>
    </item>
    <item>
      <title>Tom &amp;amp; Jerry&nbsp;&#8217;s   &lt;i&gt;day&lt;/i&gt;</title>
      <guid>https://example.com/2</guid>
    </item>
    <item>
      <atom:link rel="alternate" href="/3"/>
      <description>&lt;p&gt;A post with no title, only a description that runs on and on well past the length of a short line here.&lt;/p&gt;</description>
    </item>
    <item><link>https://example.com/4/path</link></item>
    <item><title>No address</title><guid isPermaLink="false">x</guid></item>
  </channel>
</rss>`;

describe('parseFeed', () => {
  it('reads RSS 2.0: CDATA, entities, guid, atom:link, ttl, titles made up for untitled items', () => {
    const feed = parseFeed(RSS, 'application/rss+xml', 'https://example.com/feed');
    assert.equal(feed.title, 'Notes & News');
    assert.equal(feed.ttlMs, 3_600_000);
    assert.deepEqual(feed.items, [
      {key: 'tag:example.com,2026:1', title: 'First post', url: 'https://example.com/1'},
      {key: 'https://example.com/2', title: 'Tom & Jerry ’s day', url: 'https://example.com/2'},
      {key: 'https://example.com/3', title: 'A post with no title, only a description that runs on and on well past the…', url: 'https://example.com/3'},
      {key: 'https://example.com/4/path', title: 'example.com/4/path', url: 'https://example.com/4/path'},
    ]);
  });

  it('reads RSS 1.0 (RDF)', () => {
    const feed = parseFeed(`<?xml version="1.0"?>
      <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns="http://purl.org/rss/1.0/" xmlns:dc="http://purl.org/dc/elements/1.1/">
        <channel rdf:about="https://r.example/"><title>RDF site</title><link>https://r.example/</link></channel>
        <item rdf:about="https://r.example/a"><title>One</title><link>https://r.example/a</link><dc:date>2026-01-01</dc:date></item>
        <item rdf:about="https://r.example/b"><title>Two</title><link>b</link></item>
      </rdf:RDF>`, 'application/rdf+xml', 'https://r.example/index.rdf');
    assert.equal(feed.title, 'RDF site');
    assert.deepEqual(feed.items, [
      {key: 'https://r.example/a', title: 'One', url: 'https://r.example/a'},
      {key: 'https://r.example/b', title: 'Two', url: 'https://r.example/b'},
    ]);
  });

  it('reads Atom: xml:base, relative links, the alternate HTML link, text types', () => {
    const feed = parseFeed(`<?xml version="1.0" encoding="utf-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom" xml:base="https://blog.example/en/">
        <title type="html">&lt;b&gt;Blog&lt;/b&gt;</title>
        <entry xml:base="posts/">
          <id>urn:uuid:1</id>
          <title type="text">Tags &lt;in&gt; text</title>
          <link rel="enclosure" href="talk.mp3"/>
          <link rel="alternate" type="application/pdf" href="one.pdf"/>
          <link rel="alternate" type="text/html" href="one.html"/>
        </entry>
        <entry>
          <id>https://blog.example/two</id>
          <title type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml">Two <b>bold</b></div></title>
        </entry>
        <entry>
          <id>urn:uuid:3</id>
          <link href="/three"/>
          <summary>Summary only</summary>
        </entry>
      </feed>`, 'application/atom+xml', 'https://blog.example/feed.atom');
    assert.equal(feed.title, 'Blog');
    assert.deepEqual(feed.items, [
      {key: 'urn:uuid:1', title: 'Tags <in> text', url: 'https://blog.example/en/posts/one.html'},
      {key: 'https://blog.example/two', title: 'Two bold', url: 'https://blog.example/two'},
      {key: 'urn:uuid:3', title: 'Summary only', url: 'https://blog.example/three'},
    ]);
  });

  it('reads Atom with a prefixed namespace', () => {
    const feed = parseFeed(`<a:feed xmlns:a="http://www.w3.org/2005/Atom"><a:title>P</a:title><a:entry><a:id>1</a:id><a:title>One</a:title><a:link href="https://p.example/1"/></a:entry></a:feed>`,
      undefined, 'https://p.example/');
    assert.deepEqual(feed, {title: 'P', items: [{key: '1', title: 'One', url: 'https://p.example/1'}]});
  });

  it('reads JSON Feed 1.0 and 1.1', () => {
    const feed = parseFeed(JSON.stringify({
      version: 'https://jsonfeed.org/version/1.1', title: 'JSON site', home_page_url: 'https://j.example/',
      items: [
        {id: '1', url: 'https://j.example/1', title: 'One'},
        {id: 2, external_url: '/elsewhere', content_text: 'Text only'},
        {id: '3', url: 'https://j.example/3', content_html: '<p>Html <b>only</b></p>'},
        {url: 'https://j.example/4', summary: 'A summary'},
        'junk',
      ],
    }), 'application/feed+json', 'https://j.example/feed.json');
    assert.deepEqual(feed, {title: 'JSON site', items: [
      {key: '1', title: 'One', url: 'https://j.example/1'},
      {key: '2', title: 'Text only', url: 'https://j.example/elsewhere'},
      {key: '3', title: 'Html only', url: 'https://j.example/3'},
      {key: 'https://j.example/4', title: 'A summary', url: 'https://j.example/4'},
    ]});
    assert.equal(parseFeed('{"version":"https://jsonfeed.org/version/1","items":[]}', 'application/json', 'https://j.example/').items.length, 0);
  });

  it('answers null for anything that isn’t a feed', () => {
    for (const text of ['', 'just text', '{"a":1}', '{not json', '<html><body>hi</body></html>', '<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"/>',
      '<RDF><item/></RDF>']) assert.equal(parseFeed(text, undefined, 'https://x.example/'), null, text);
  });

  it('decodes ISO-8859-1 named by the XML declaration or Content-Type', () => {
    const xml = '<?xml version="1.0" encoding="ISO-8859-1"?><rss><channel><title>Café</title><item><title>Über</title><link>https://x.example/1</link></item></channel></rss>';
    const bytes = Uint8Array.from(xml, char => char.charCodeAt(0));
    const feed = parseFeed(decodeText(bytes, 'text/xml'), 'text/xml', 'https://x.example/');
    assert.equal(feed.title, 'Café');
    assert.equal(feed.items[0].title, 'Über');
    assert.equal(decodeText(Uint8Array.from('<p>é</p>', char => char.charCodeAt(0)), 'text/html; charset=iso-8859-1'), '<p>é</p>');
    assert.equal(decodeText(new TextEncoder().encode('﻿é'), 'text/xml; charset=iso-8859-1'), 'é');
  });
});

describe('findFeeds', () => {
  it('reads <link rel=alternate> of feed types against <base href>, each once, in the page’s order', () => {
    const feeds = findFeeds(`<!doctype html><html><head><title> The Site </title><base href="/blog/">
      <link rel="stylesheet" href="s.css">
      <link rel="Alternate  home" type="application/rss+xml; charset=utf-8" href="rss.xml" title="Posts">
      <link rel="alternate" type="application/atom+xml" href="https://site.example/blog/rss.xml">
      <link rel="alternate" type="APPLICATION/ATOM+XML" href="atom.xml">
      <link rel="alternate" type="text/html" href="other.html">
      <link rel="alternate" type="application/feed+json" href="javascript:alert(1)">
      <link rel="alternate" type="application/json" href="//cdn.example/feed.json" title="  JSON  ">
      </head><body><a rel="alternate" type="application/rss+xml" href="a.xml">a</a></body></html>`, 'https://site.example/blog/post/1');
    assert.deepEqual(feeds, [
      {url: 'https://site.example/blog/rss.xml', title: 'Posts', type: 'rss'},
      {url: 'https://site.example/blog/atom.xml', title: 'The Site', type: 'atom'},
      {url: 'https://cdn.example/feed.json', title: 'JSON', type: 'json'},
    ]);
    assert.deepEqual(findFeeds('<html><head><link rel="alternate" type="application/rss+xml" href="feed"></head></html>', 'https://n.example/a/'),
      [{url: 'https://n.example/a/feed', title: 'n.example', type: 'rss'}]);
  });
});

/** A stand-in fetch answering from `routes` (url → Response or function of the request), recording the requests. */
function server(routes) {
  const requests = [];
  const fetch = async (url, init) => {
    requests.push({url, headers: new Headers(init.headers), redirect: init.redirect});
    const route = routes[url];
    if (!route) throw new TypeError('fetch failed');
    return typeof route === 'function' ? route(new Headers(init.headers)) : route.clone();
  };
  return {requests, context: (fields = {}) => ({validators: {}, signal: new AbortController().signal, fetch, githubToken: async () => null, interactive: false, ...fields})};
}
const ATOM = '<feed xmlns="http://www.w3.org/2005/Atom"><title>F</title><entry><id>1</id><title>One</title><link href="https://f.example/1"/></entry></feed>';
const ok = (body, headers = {}) => new Response(body, {headers: {'content-type': 'application/atom+xml', ...headers}});
const redirect = (status, location) => new Response(null, {status, headers: {location}});
const rejects = (promise, failure, extra = {}) => assert.rejects(promise, error => error instanceof FetchError && error.failure === failure
  && Object.entries(extra).every(([key, value]) => typeof value === 'function' ? value(error[key]) : error[key] === value));

describe('feedDriver.fetch', () => {
  it('sends the etiquette headers and validators, and keeps the new validators and freshness', async () => {
    const {requests, context} = server({'https://f.example/feed': ok(ATOM, {etag: '"v2"', 'last-modified': 'Tue, 01 Dec 2026 00:00:00 GMT', 'cache-control': 'public, max-age=7200'})});
    const result = await feedDriver.fetch({kind: 'feed', url: 'https://f.example/feed'}, context({validators: {etag: '"v1"', lastModified: 'Mon, 30 Nov 2026 00:00:00 GMT'}}));
    const [{headers, redirect: mode}] = requests;
    assert.equal(headers.get('if-none-match'), '"v1"');
    assert.equal(headers.get('if-modified-since'), 'Mon, 30 Nov 2026 00:00:00 GMT');
    assert.match(headers.get('accept'), /^application\/rss\+xml, application\/atom\+xml, application\/feed\+json/);
    assert.match(headers.get('user-agent'), /^Aux\/\S+ \(live folders; \+https:\/\/withaux\.com\)$/);
    assert.equal(mode, 'manual');
    assert.deepEqual(result, {status: 'ok', items: [{key: '1', title: 'One', url: 'https://f.example/1'}], title: 'F', etag: '"v2"', lastModified: 'Tue, 01 Dec 2026 00:00:00 GMT', freshMs: 7_200_000});
  });

  it('answers not-modified on 304, keeping validators the server doesn’t resend; no-store gives no freshness', async () => {
    const {context} = server({'https://f.example/feed': new Response(null, {status: 304, headers: {etag: '"v3"', 'cache-control': 'no-store, max-age=99'}})});
    assert.deepEqual(await feedDriver.fetch({kind: 'feed', url: 'https://f.example/feed'}, context({validators: {etag: '"v1"', lastModified: 'Mon, 30 Nov 2026 00:00:00 GMT'}})),
      {status: 'not-modified', etag: '"v3"', lastModified: 'Mon, 30 Nov 2026 00:00:00 GMT'});
  });

  it('takes the longer of Expires and a feed’s ttl', async () => {
    const rss = '<rss><channel><ttl>30</ttl><item><title>A</title><link>https://f.example/a</link></item></channel></rss>';
    const {context} = server({'https://f.example/feed': ok(rss, {date: 'Tue, 01 Dec 2026 00:00:00 GMT', expires: 'Tue, 01 Dec 2026 00:10:00 GMT'})});
    assert.equal((await feedDriver.fetch({kind: 'feed', url: 'https://f.example/feed'}, context())).freshMs, 1_800_000);
  });

  it('follows permanent redirects as a move, and temporary ones without', async () => {
    const {context, requests} = server({
      'https://old.example/feed': redirect(301, 'https://mid.example/feed'), 'https://mid.example/feed': redirect(308, '/final'), 'https://mid.example/final': ok(ATOM),
      'https://tmp.example/feed': redirect(302, 'https://mid.example/feed'),
      'https://mixed.example/feed': redirect(301, 'https://tmp.example/feed'),
    });
    assert.equal((await feedDriver.fetch({kind: 'feed', url: 'https://old.example/feed'}, context())).movedTo, 'https://mid.example/final');
    assert.ok(requests.every(request => request.headers.get('user-agent')));
    assert.equal((await feedDriver.fetch({kind: 'feed', url: 'https://tmp.example/feed'}, context())).movedTo, undefined);
    assert.equal((await feedDriver.fetch({kind: 'feed', url: 'https://mixed.example/feed'}, context())).movedTo, undefined);
    const looping = server({'https://loop.example/a': redirect(302, '/b'), 'https://loop.example/b': redirect(302, '/a')});
    await rejects(feedDriver.fetch({kind: 'feed', url: 'https://loop.example/a'}, looping.context()), 'invalid');
    assert.equal(looping.requests.length, 11);
    const outward = server({'https://o.example/': redirect(301, 'file:///etc/passwd')});
    await rejects(feedDriver.fetch({kind: 'feed', url: 'https://o.example/'}, outward.context()), 'invalid');
  });

  it('carries a permanent move on a 304', async () => {
    const {context} = server({'https://old.example/feed': redirect(301, 'https://new.example/feed'), 'https://new.example/feed': new Response(null, {status: 304})});
    assert.deepEqual(await feedDriver.fetch({kind: 'feed', url: 'https://old.example/feed'}, context({validators: {etag: '"e"'}})),
      {status: 'not-modified', etag: '"e"', movedTo: 'https://new.example/feed'});
  });

  it('says why a fetch failed', async () => {
    const url = 'https://f.example/feed', fetchWith = response => feedDriver.fetch({kind: 'feed', url}, server({[url]: response}).context());
    await rejects(fetchWith(new Response('', {status: 404})), 'not-found');
    await rejects(fetchWith(new Response('', {status: 410})), 'gone');
    await rejects(fetchWith(new Response('', {status: 401})), 'auth');
    await rejects(fetchWith(new Response('', {status: 403})), 'auth');
    await rejects(fetchWith(new Response('', {status: 429, headers: {'retry-after': '120'}})), 'rate-limited', {retryAfterMs: 120_000});
    await rejects(fetchWith(new Response('', {status: 503, headers: {'retry-after': new Date(Date.now() + 60_000).toUTCString()}})), 'rate-limited',
      {retryAfterMs: ms => ms > 50_000 && ms <= 60_000});
    await rejects(fetchWith(new Response('', {status: 503})), 'server');
    await rejects(fetchWith(new Response('', {status: 500})), 'server');
    await rejects(fetchWith(new Response('not a feed', {headers: {'content-type': 'text/plain'}})), 'invalid', {message: 'This address isn’t a feed.'});
    await rejects(feedDriver.fetch({kind: 'feed', url: 'https://down.example/'}, server({}).context()), 'offline');
  });

  it('rethrows when called off', async () => {
    const controller = new AbortController(), abort = new DOMException('stopped', 'AbortError');
    const context = {...server({}).context(), signal: controller.signal, fetch: async () => { controller.abort(abort); throw abort; }};
    await assert.rejects(feedDriver.fetch({kind: 'feed', url: 'https://f.example/feed'}, context), error => error === abort);
  });

  it('stops reading past 10 MB', async () => {
    let sent = 0;
    const body = new ReadableStream({pull(controller) {
      sent += 1 << 20;
      controller.enqueue(new Uint8Array(1 << 20).fill(32));
    }});
    const url = 'https://big.example/feed';
    await rejects(feedDriver.fetch({kind: 'feed', url}, server({[url]: () => new Response(body)}).context()), 'invalid', {message: 'This feed is larger than 10 MB.'});
    assert.ok(sent <= MAX_BODY + (2 << 20));
    await rejects(feedDriver.fetch({kind: 'feed', url}, server({[url]: () => new Response('', {headers: {'content-length': String(MAX_BODY + 1)}})}).context()), 'invalid');
  });

  it('follows the feed a page names, from then on', async () => {
    const page = `<!doctype html><html><head><title>Blog</title>
      <link rel="alternate" type="application/atom+xml" href="/feed.atom" title="Atom">
      <link rel="alternate" type="application/rss+xml" href="/feed.rss"></head></html>`;
    const {context, requests} = server({
      'https://b.example/': new Response(page, {headers: {'content-type': 'text/html; charset=utf-8'}}),
      'https://b.example/feed.atom': ok(ATOM),
      'https://none.example/': new Response('<html><head><title>x</title></head></html>', {headers: {'content-type': 'text/html'}}),
    });
    const result = await feedDriver.fetch({kind: 'feed', url: 'https://b.example/'}, context({validators: {etag: '"page"'}}));
    assert.equal(requests[1].headers.get('if-none-match'), null);
    assert.deepEqual(result, {status: 'ok', items: [{key: '1', title: 'One', url: 'https://f.example/1'}], title: 'F', movedTo: 'https://b.example/feed.atom', feeds: [
      {url: 'https://b.example/feed.atom', title: 'Atom', type: 'atom'},
      {url: 'https://b.example/feed.rss', title: 'Blog', type: 'rss'},
    ]});
    await rejects(feedDriver.fetch({kind: 'feed', url: 'https://none.example/'}, context()), 'invalid', {message: 'This page doesn’t name a feed.'});
  });

  it('reads a feed served as text/html', async () => {
    const {context} = server({'https://f.example/feed': new Response(ATOM, {headers: {'content-type': 'text/html'}})});
    assert.equal((await feedDriver.fetch({kind: 'feed', url: 'https://f.example/feed'}, context())).items.length, 1);
  });
});
