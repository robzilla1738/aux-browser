import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import {GITHUB_SIGN_IN, githubDriver, githubLogin} from '../src/live-folders/github.ts';
import {FetchError} from '../src/live-folders/source.ts';

const SEARCH = 'https://api.github.com/search/issues';
const result = n => ({node_id: `PR_${n}`, title: `Fix ${n}`, html_url: `https://github.com/aux/aux/pull/${n}`, updated_at: `2026-12-0${n}T00:00:00Z`});
const json = (body, init = {}) => new Response(JSON.stringify(body), {...init, headers: {'content-type': 'application/json', ...init.headers}});

/** A stand-in fetch answering each request with the next of `answers` (a Response, or a function of the request). */
function github(answers, token = 'tok') {
  const requests = [];
  const fetch = async (url, init) => {
    const request = {url: new URL(url), headers: new Headers(init.headers)};
    requests.push(request);
    const answer = answers.shift();
    if (!answer) throw new TypeError('fetch failed');
    return typeof answer === 'function' ? answer(request) : answer;
  };
  const context = (fields = {}) => ({validators: {}, signal: new AbortController().signal, fetch, githubToken: async () => token, interactive: false, ...fields});
  return {requests, context, fetch};
}
const rejects = (promise, failure, extra = {}) => assert.rejects(promise, error => error instanceof FetchError && error.failure === failure
  && Object.entries(extra).every(([key, value]) => typeof value === 'function' ? value(error[key]) : error[key] === value));

describe('githubDriver.fetch', () => {
  it('runs the folder’s search, newest activity first, with GitHub’s headers', async () => {
    const {requests, context} = github([json({total_count: 2, items: [result(2), result(1), {title: 'no id'}]}, {headers: {etag: 'W/"a"', 'cache-control': 'private, max-age=60'}})]);
    const got = await githubDriver.fetch({kind: 'github', filter: 'review-requested', repo: 'aux/aux'}, context());
    const [{url, headers}] = requests;
    assert.equal(url.origin + url.pathname, SEARCH);
    assert.equal(url.searchParams.get('q'), 'is:pr is:open archived:false review-requested:@me repo:aux/aux');
    assert.deepEqual([url.searchParams.get('sort'), url.searchParams.get('order'), url.searchParams.get('per_page')], ['updated', 'desc', '100']);
    assert.equal(headers.get('authorization'), 'Bearer tok');
    assert.equal(headers.get('accept'), 'application/vnd.github+json');
    assert.equal(headers.get('x-github-api-version'), '2022-11-28');
    assert.match(headers.get('user-agent'), /^Aux\/\S+ \(live folders/);
    assert.equal(headers.get('if-none-match'), null);
    assert.deepEqual(got, {status: 'ok', etag: 'W/"a"', freshMs: 60_000, items: [
      {key: 'PR_2', title: 'Fix 2', url: 'https://github.com/aux/aux/pull/2', version: Date.parse('2026-12-02T00:00:00Z')},
      {key: 'PR_1', title: 'Fix 1', url: 'https://github.com/aux/aux/pull/1', version: Date.parse('2026-12-01T00:00:00Z')},
    ]});
  });

  it('follows every next page; validators come from the first', async () => {
    const next = page => `<${SEARCH}?q=x&page=${page}>; rel="next", <${SEARCH}?q=x&page=3>; rel="last"`;
    const {requests, context} = github([
      json({items: [result(1)]}, {headers: {etag: '"p1"', link: next(2)}}),
      json({items: [result(2)]}, {headers: {etag: '"p2"', link: next(3)}}),
      json({items: [result(3), result(1)]}, {headers: {etag: '"p3"', link: `<${SEARCH}?q=x&page=1>; rel="first"`}}),
    ]);
    const got = await githubDriver.fetch({kind: 'github', filter: 'search', search: 'is:pr label:bug'}, context({validators: {etag: '"old"'}}));
    assert.deepEqual(requests.map(request => request.url.searchParams.get('page')), [null, '2', '3']);
    assert.equal(requests[0].headers.get('if-none-match'), '"old"');
    assert.equal(requests[1].headers.get('if-none-match'), null);
    assert.equal(requests[2].headers.get('authorization'), 'Bearer tok');
    assert.equal(got.etag, '"p1"');
    assert.deepEqual(got.items.map(item => item.key), ['PR_1', 'PR_2', 'PR_3']);
  });

  it('fails the whole fetch when a later page fails, and sends the token only to GitHub’s API', async () => {
    const {context} = github([json({items: [result(1)]}, {headers: {link: `<${SEARCH}?page=2>; rel="next"`}}), new Response('', {status: 502})]);
    await rejects(githubDriver.fetch({kind: 'github', filter: 'authored'}, context()), 'server');
    const away = github([json({items: [result(1)]}, {headers: {link: '<https://evil.example/search?page=2>; rel="next"'}})]);
    assert.equal((await githubDriver.fetch({kind: 'github', filter: 'authored'}, away.context())).items.length, 1);
    assert.equal(away.requests.length, 1);
  });

  it('answers not-modified on 304 with the ETag', async () => {
    const {context} = github([new Response(null, {status: 304, headers: {etag: '"same"'}})]);
    assert.deepEqual(await githubDriver.fetch({kind: 'github', filter: 'mentioned'}, context({validators: {etag: '"same"'}})), {status: 'not-modified', etag: '"same"'});
    const bare = github([new Response(null, {status: 304})]);
    assert.deepEqual(await githubDriver.fetch({kind: 'github', filter: 'mentioned'}, bare.context({validators: {etag: '"kept"'}})), {status: 'not-modified', etag: '"kept"'});
  });

  it('asks for a sign-in without a token, or when GitHub refuses it', async () => {
    const none = github([], null);
    await rejects(githubDriver.fetch({kind: 'github', filter: 'assigned'}, none.context()), 'auth', {message: GITHUB_SIGN_IN});
    assert.equal(none.requests.length, 0);
    let asked;
    const interactive = github([], null);
    await rejects(githubDriver.fetch({kind: 'github', filter: 'assigned'}, interactive.context({interactive: true, githubToken: async options => (asked = options, null)})), 'auth');
    assert.deepEqual(asked, {interactive: true});
    await rejects(githubDriver.fetch({kind: 'github', filter: 'assigned'}, github([json({message: 'Bad credentials'}, {status: 401})]).context()), 'auth',
      {message: m => m.startsWith('GitHub didn’t accept the sign-in.')});
    await rejects(githubDriver.fetch({kind: 'github', filter: 'assigned'}, github([json({message: 'Resource protected by organization SAML enforcement.'}, {status: 403})]).context()), 'auth',
      {message: 'GitHub refused this search: Resource protected by organization SAML enforcement.'});
  });

  it('waits out GitHub’s rate limits', async () => {
    const reset = Math.floor(Date.now() / 1000) + 600;
    await rejects(githubDriver.fetch({kind: 'github', filter: 'assigned'}, github([json({message: 'API rate limit exceeded'},
      {status: 403, headers: {'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset)}})]).context()), 'rate-limited', {retryAfterMs: ms => ms > 590_000 && ms <= 600_000});
    await rejects(githubDriver.fetch({kind: 'github', filter: 'assigned'}, github([json({message: 'secondary rate limit'},
      {status: 403, headers: {'x-ratelimit-remaining': '12', 'retry-after': '30'}})]).context()), 'rate-limited', {retryAfterMs: 30_000});
    await rejects(githubDriver.fetch({kind: 'github', filter: 'assigned'}, github([json({}, {status: 429})]).context()), 'rate-limited', {retryAfterMs: undefined});
  });

  it('says why GitHub couldn’t run a search', async () => {
    const refused = json({message: 'Validation Failed', errors: [{message: 'The listed users and repositories cannot be searched either because the resources do not exist or you do not have permission to view them.'}]}, {status: 422});
    await rejects(githubDriver.fetch({kind: 'github', filter: 'search', search: 'repo:nobody/none'}, github([refused]).context()), 'invalid',
      {message: 'GitHub couldn’t run this search: The listed users and repositories cannot be searched either because the resources do not exist or you do not have permission to view them.'});
    await rejects(githubDriver.fetch({kind: 'github', filter: 'search', search: 'x'}, github([json({message: 'Validation Failed'}, {status: 422})]).context()), 'invalid',
      {message: 'GitHub couldn’t run this search: Validation Failed'});
    await rejects(githubDriver.fetch({kind: 'github', filter: 'authored'}, github([new Response('', {status: 503})]).context()), 'server');
    await rejects(githubDriver.fetch({kind: 'github', filter: 'authored'}, github([]).context()), 'offline');
  });
});

describe('githubLogin', () => {
  it('answers the login, or null when GitHub refuses the token', async () => {
    const {fetch, requests} = github([json({login: 'octocat'}), json({message: 'Bad credentials'}, {status: 401})]);
    assert.equal(await githubLogin('tok', fetch, new AbortController().signal), 'octocat');
    assert.equal(requests[0].url.href, 'https://api.github.com/user');
    assert.equal(requests[0].headers.get('authorization'), 'Bearer tok');
    assert.equal(await githubLogin('bad', fetch, new AbortController().signal), null);
  });
});
