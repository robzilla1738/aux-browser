import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {mock, test} from 'node:test';
import type {AuxChrome} from './chrome.ts';
import {profileIdsOf, type ProfileContext} from './binding.ts';
import {createDaemon, DaemonError, EVENT_PING_MS, isUnreachable, STALL_CHECK_MS} from './daemon.ts';

const KEY = 'aux.daemonAuth.v2';
const START = 1_000_000_000;
const ACCOUNT = {id: 7, name: 'Local', provider: 'anonymous', mode: 'local', authStatus: 'active'};
const plainRefusal = (status: number, code: string) => new Response(JSON.stringify({error: {code, message: `${code} refused`}}), {status});
const trpcRefusal = (status: number, code: string, message: string) => new Response(JSON.stringify({error: {message, code: -32004, data: {code, httpStatus: status, appCode: 'DISK_FULL'}}}), {status});

type Route = unknown | ((authorization: string, url: URL, body: unknown) => unknown);

/** A daemon answering from `routes` (path → reply, Response, or function), with a browser that records what it is asked. */
function connect(routes: Record<string, Route> = {}, profile: ProfileContext | null = {profileId: 'P1', chromiumProfileId: 'C1'}, browser: {chatSpace?(request: object): Promise<unknown>; inAux?: boolean; session?: Record<string, unknown>; local?: Record<string, unknown>; proof?: string | null} = {}) {
  const requests: string[] = [];
  const bodies: unknown[] = [];
  const signals: (AbortSignal | null | undefined)[] = [];
  const session: Record<string, unknown> = {...browser.session};
  const local: Record<string, unknown> = {...browser.local};
  const removed: string[] = [];
  const waits: number[] = [];
  const profileListeners: (() => void)[] = [];
  const seen = {clock: START, exchanges: 0, profileReads: 0, signed: 0};
  const fetch = (async (input: string, init: RequestInit = {}) => {
    const url = new URL(input);
    const authorization = ((init.headers ?? {}) as Record<string, string>).authorization ?? '';
    const body = init.body ? JSON.parse(init.body as string) : undefined;
    requests.push(`${init.method ?? 'GET'} ${url.pathname}${url.search}${authorization ? ` [${authorization.split(' ')[1]}]` : ''}`);
    bodies.push(body);
    signals.push(init.signal);
    // This installation's daemon answers the nonce with its proof; `proof` stands another process in its place (null: none at all).
    if (url.pathname === '/auth/daemon/challenge' && !(url.pathname in routes)) return Response.json({challenge: 'Q', challengeId: 'C', ...(browser.proof === null ? {} : {proof: browser.proof ?? `proof:${url.searchParams.get('nonce')}:Q`})});
    if (url.pathname === '/auth/daemon/session') return Response.json({access_token: `T${++seen.exchanges}`, expiresInSeconds: 86_400, token_type: 'AuxDaemonSessionToken'});
    const route = routes[url.pathname];
    // As fetch does, an abort fails the call with the signal's reason.
    const aborted = new Promise<never>((_, reject) => init.signal?.addEventListener('abort', () => reject(init.signal!.reason), {once: true}));
    const answer = await Promise.race([typeof route === 'function' ? route(authorization, url, body) : route, aborted]);
    return answer instanceof Response ? answer : Response.json(answer ?? {result: {data: null}});
  }) as typeof globalThis.fetch;
  const chrome = {
    ...(browser.chatSpace && {auxBrowserPreferences: {commitCommand: browser.chatSpace}}),
    storage: {
      session: {get: async (key: string) => (key in session ? {[key]: session[key]} : {}), set: async (items: object) => void Object.assign(session, items), remove: async (key: string) => void delete session[key]},
      local: {get: async (key: string) => (key in local ? {[key]: local[key]} : {}), set: async (items: object) => void Object.assign(local, items), remove: async (key: string) => void removed.push(`chrome.storage.local:${key}`)},
    },
    auxAccount: {
      getProfileContext: async () => (seen.profileReads++, profile),
      signDaemonAuthChallenge: async (challenge: string) => (seen.signed++, {signedChallenge: `signed:${challenge}`}),
      verifyDaemonProof: async ({nonce, challenge, proof}: {nonce: string; challenge: string; proof: string}) => ({verified: proof === `proof:${nonce}:${challenge}`}),
      onProfileContextChanged: {addListener: (listener: () => void) => void profileListeners.push(listener), removeListener() {}},
      ...(browser.inAux === false ? {} : {setProfileAccount() {}}),
    },
  } as unknown as AuxChrome;
  const daemon = createDaemon(chrome, {fetch, now: () => seen.clock, wait: async ms => void waits.push(ms), localStorage: {removeItem: key => void removed.push(`localStorage:${key}`)}, nonce: () => 'N'});
  return {daemon, requests, bodies, signals, session, local, removed, waits, seen, setProfile: (next: ProfileContext | null) => ((profile = next), profileListeners.forEach(listener => listener()))};
}

// ---- tRPC (2)

test('a query is a GET with its input in the address, a mutation a POST with its input as the body', async () => {
  const {daemon, requests, bodies} = connect({'/trpc/sessions.turns.list': {result: {data: [1]}}, '/trpc/accounts.current': {result: {data: {accountId: 3}}}, '/trpc/chats.rename': {result: {data: {ok: true}}}});
  assert.deepEqual(await daemon.query('sessions.turns.list', {accountId: 7, sessionId: 'a b'}), [1]);
  assert.deepEqual(await daemon.query('accounts.current'), {accountId: 3});
  assert.deepEqual(await daemon.mutate('chats.rename', {accountId: 7, title: 'New'}), {ok: true});
  assert.deepEqual(requests.slice(2), ['GET /trpc/sessions.turns.list?input=%7B%22accountId%22%3A7%2C%22sessionId%22%3A%22a%20b%22%7D [T1]', 'GET /trpc/accounts.current [T1]', 'POST /trpc/chats.rename [T1]']);
  assert.deepEqual(bodies.at(-1), {accountId: 7, title: 'New'});
});

test("a refusal throws the daemon's message with the name to branch on, in both error forms", async () => {
  const {daemon} = connect({'/trpc/remoteControl.status': trpcRefusal(404, 'NOT_FOUND', 'Account not found'), '/trpc/meta.version': plainRefusal(503, 'SERVICE_UNAVAILABLE'), '/trpc/meta.broken': new Response('oops', {status: 500})});
  const refusal = async (path: string) => daemon.query(path).then(() => assert.fail('no refusal'), failure => failure as DaemonError);
  const notFound = await refusal('remoteControl.status');
  assert.deepEqual([notFound instanceof DaemonError, notFound.message, notFound.code, notFound.status, notFound.appCode], [true, 'Account not found', 'NOT_FOUND', 404, 'DISK_FULL']);
  assert.deepEqual([(await refusal('meta.version')).code, (await refusal('meta.version')).status], ['SERVICE_UNAVAILABLE', 503]);
  assert.deepEqual([(await refusal('meta.broken')).message, (await refusal('meta.broken')).code], ['The daemon answered 500.', undefined]);
});

// ---- The token (3)

test('the first request exchanges a signed challenge once, stores the token as a JSON string, and clears the old places', async () => {
  const {daemon, requests, bodies, session, removed} = connect();
  await Promise.all([daemon.query('meta.a'), daemon.query('meta.b')]);
  await daemon.query('meta.c');
  assert.deepEqual([requests.slice(0, 2), requests.slice(2, 4).sort(), requests.slice(4)], [['GET /auth/daemon/challenge?clientKind=agent-manager-extension&nonce=N', 'POST /auth/daemon/session'], ['GET /trpc/meta.a [T1]', 'GET /trpc/meta.b [T1]'], ['GET /trpc/meta.c [T1]']]);
  assert.deepEqual(bodies[1], {challengeId: 'C', signedChallenge: 'signed:Q'});
  assert.deepEqual([typeof session[KEY], JSON.parse(session[KEY] as string)], ['string', {accessToken: 'T1', cachedAt: START, expiresAt: START + 86_400_000}]);
  assert.deepEqual(removed, [`localStorage:${KEY}`, `chrome.storage.local:${KEY}`]);
});

test('a daemon whose proof the browser verifies is signed in to; one whose proof fails, or that sends none, gets no signed challenge and no call', async () => {
  const proven = connect();
  await proven.daemon.query('meta.a');
  assert.deepEqual([proven.seen.signed, proven.seen.exchanges, proven.requests.at(-1)], [1, 1, 'GET /trpc/meta.a [T1]']);
  for (const proof of ['proof:another-nonce:Q', null]) {
    const {daemon, requests, seen, session} = connect({}, undefined, {proof});
    await assert.rejects(daemon.query('meta.a'), /Another program is answering/);
    assert.deepEqual([requests, seen.signed, seen.exchanges, KEY in session], [['GET /auth/daemon/challenge?clientKind=agent-manager-extension&nonce=N'], 0, 0, false]);
  }
});

test('a daemon that is still starting when asked for a challenge is not ready, and nothing is signed', async () => {
  const {daemon, seen} = connect({'/auth/daemon/challenge': () => plainRefusal(503, 'SERVICE_UNAVAILABLE')});
  const failure = await daemon.query('meta.a').then(() => assert.fail('no refusal'), failure => failure as DaemonError);
  assert.deepEqual([failure instanceof DaemonError, failure.status, seen.signed], [true, 503, 0]);
});

test('a token another page stored is used without an exchange', async () => {
  const stored = JSON.stringify({accessToken: 'SHARED', cachedAt: START - 1_000, expiresAt: START + 60_000});
  const {daemon, requests} = connect({}, undefined, {session: {[KEY]: stored}});
  await daemon.query('meta.a');
  assert.deepEqual(requests, ['GET /trpc/meta.a [SHARED]']);
});

test('a stored token that is too old, about to expire, misshapen or not JSON is removed and replaced', async () => {
  for (const stored of [
    JSON.stringify({accessToken: 'OLD', cachedAt: START - 12 * 3_600_000, expiresAt: START + 60_000}),
    JSON.stringify({accessToken: 'ENDING', cachedAt: START, expiresAt: START + 10_000}),
    JSON.stringify({accessToken: 5, cachedAt: START, expiresAt: START + 60_000}),
    JSON.stringify({token: 'x'}),
    'not json',
    {accessToken: 'OBJECT', cachedAt: START, expiresAt: START + 60_000},
  ]) {
    const {daemon, requests, session} = connect({}, undefined, {session: {[KEY]: stored}});
    await daemon.query('meta.a');
    assert.deepEqual([requests.at(-1), JSON.parse(session[KEY] as string).accessToken], ['GET /trpc/meta.a [T1]', 'T1']);
  }
});

test('the token in memory is replaced ten seconds before it expires and twelve hours after it was made', async () => {
  const {daemon, requests, seen} = connect();
  await daemon.query('meta.a');
  seen.clock += 12 * 3_600_000 - 1;
  await daemon.query('meta.a');
  seen.clock += 1;
  await daemon.query('meta.a');
  assert.deepEqual(requests.filter(request => request.includes('/trpc/')), ['GET /trpc/meta.a [T1]', 'GET /trpc/meta.a [T1]', 'GET /trpc/meta.a [T2]']);
});

test('a 401 UNAUTHORIZED forgets the token everywhere, signs in once and sends once more', async () => {
  const {daemon, requests, session} = connect({'/trpc/meta.a': (authorization: string) => (authorization.endsWith('T1') ? plainRefusal(401, 'UNAUTHORIZED') : {result: {data: 'ok'}})});
  assert.equal(await daemon.query('meta.a'), 'ok');
  assert.deepEqual([requests.filter(request => request.includes('/trpc/')), JSON.parse(session[KEY] as string).accessToken], [['GET /trpc/meta.a [T1]', 'GET /trpc/meta.a [T2]'], 'T2']);
});


test('parallel refusals of the old token share one sign-in and cannot clear the replacement', async () => {
  const {daemon, requests, seen, session} = connect({'/trpc/meta.a': (authorization: string) => (authorization.endsWith('T1') ? plainRefusal(401, 'UNAUTHORIZED') : {result: {data: 'ok'}})});
  assert.deepEqual(await Promise.all([daemon.query('meta.a'), daemon.query('meta.a')]), ['ok', 'ok']);
  assert.equal(seen.exchanges, 2, 'the first sign-in, then one shared replacement');
  assert.deepEqual(requests.filter(request => request.includes('/trpc/')).map(request => request.replace(/^.*\[(T\d+)\]$/, '$1')), ['T1', 'T1', 'T2', 'T2']);
  assert.equal(JSON.parse(session[KEY] as string).accessToken, 'T2', 'replacement token remains persisted in session storage');
});

test('a second 401 goes to the caller, and a 401 of another kind or a 503 is not retried', async () => {
  const always = connect({'/trpc/meta.a': () => plainRefusal(401, 'UNAUTHORIZED')});
  await assert.rejects(always.daemon.query('meta.a'), (failure: DaemonError) => failure.code === 'UNAUTHORIZED' && failure.status === 401);
  assert.equal(always.seen.exchanges, 2);
  const other = connect({'/trpc/meta.a': () => plainRefusal(401, 'SOMETHING_ELSE'), '/trpc/meta.b': () => plainRefusal(503, 'SERVICE_UNAVAILABLE')});
  await assert.rejects(other.daemon.query('meta.a'));
  await assert.rejects(other.daemon.query('meta.b'), (failure: DaemonError) => failure.code === 'SERVICE_UNAVAILABLE');
  assert.equal(other.seen.exchanges, 1);
});

// ---- Which account (4)

const ensure = {'/trpc/accounts.ensureProfileAccount': {result: {data: ACCOUNT}}};

test('a profile’s account is the id of the record ensureProfileAccount returns, and the binding keeps the profile', async () => {
  const profile = {profileId: 'P1', chromiumProfileId: 'C1', profileIndex: 0};
  const {daemon, requests, bodies} = connect(ensure, {...profile, isCurrent: true} as ProfileContext);
  const binding = await daemon.binding();
  assert.deepEqual([binding, profileIdsOf(binding), requests.at(-1), bodies.at(-1)], [{accountId: 7, browserProfile: profile}, ['P1', 'C1'], 'POST /trpc/accounts.ensureProfileAccount [T1]', profile]);
});

test('the binding is kept a minute and dropped when the browser says the profile changed', async () => {
  const {daemon, seen, setProfile} = connect(ensure);
  await daemon.binding();
  seen.clock += 59_000;
  await daemon.binding();
  assert.equal(seen.profileReads, 1);
  seen.clock += 2_000;
  await daemon.binding();
  assert.equal(seen.profileReads, 2);
  setProfile({profileId: 'P2'});
  assert.deepEqual((await daemon.binding()).browserProfile, {profileId: 'P2'});
});

test('a lookup overtaken by a profile change is done again for the new profile', async () => {
  let release!: () => void;
  const held = new Promise<void>(resolve => (release = resolve));
  const {daemon, setProfile} = connect({'/trpc/accounts.ensureProfileAccount': async (_: string, __: URL, body: ProfileContext) => {
    if (body.profileId === 'P1') await held;
    return {result: {data: {...ACCOUNT, id: body.profileId === 'P1' ? 7 : 8}}};
  }});
  const first = daemon.binding();
  await new Promise(resolve => setImmediate(resolve));
  setProfile({profileId: 'P2'});
  release();
  assert.deepEqual(await first, {accountId: 8, browserProfile: {profileId: 'P2'}});
});

test('with no profile, a page inside Aux fails and a development page uses the current account', async () => {
  await assert.rejects(connect({}, null).daemon.binding(), {message: 'Aux couldn’t identify this browser profile. Reopen Aux and retry.'});
  await assert.rejects(connect({}, {profileIndex: 2}).daemon.binding(), /identify this browser profile/);
  const outside = connect({'/trpc/accounts.current': {result: {data: {accountId: 3}}}}, null, {inAux: false});
  assert.deepEqual(await outside.daemon.binding(), {accountId: 3, browserProfile: null});
});

test('a signed-in browser profile registers its exact profile with its account', async () => {
  const profile = {profileId: 'P1', profilePath: '/home/Profile 1', bindingVersion: 1, auxUserId: 'U1', boundAccountId: 9};
  const agreed = connect({'/trpc/accounts.ensureProfileAccount': {result: {data: {id: 9, mode: 'cloud', userId: 'U1'}}}}, profile);
  assert.deepEqual([await agreed.daemon.binding(), agreed.requests.at(-1), agreed.bodies.at(-1)], [{accountId: 9, browserProfile: profile}, 'POST /trpc/accounts.ensureProfileAccount [T1]', profile]);
  const changed = /^Error: The account connected to this profile changed or is unavailable\. Sign in again\.$/;
  await assert.rejects(connect({'/trpc/accounts.ensureProfileAccount': {result: {data: {id: 9, mode: 'cloud', userId: 'U2'}}}}, profile).daemon.binding(), changed);
  await assert.rejects(connect({'/trpc/accounts.ensureProfileAccount': trpcRefusal(409, 'CONFLICT', 'Account changed')}, profile).daemon.binding(), changed);
  await assert.rejects(connect({}, {...profile, boundAccountId: undefined}).daemon.binding(), changed);
  const byBoundUser = connect({'/trpc/accounts.ensureProfileAccount': {result: {data: {id: 9, mode: 'cloud', userId: 'U3'}}}}, {profileId: 'P1', bindingVersion: 2, boundUserId: 'U3', boundAccountId: 9});
  assert.equal((await byBoundUser.daemon.binding()).accountId, 9);
});

test('a profile the browser says is local must resolve to a local account', async () => {
  for (const profile of [{profileId: 'P1', bindingVersion: 1, localOnly: true, auxUserId: 'U1'}, {profileId: 'P1', bindingVersion: 1}]) {
    assert.equal((await connect(ensure, profile).daemon.binding()).accountId, 7);
    const local = /^Error: Unable to resolve this profile's local account\.$/;
    await assert.rejects(connect({'/trpc/accounts.ensureProfileAccount': {result: {data: {...ACCOUNT, mode: 'cloud'}}}}, profile).daemon.binding(), local);
    await assert.rejects(connect({'/trpc/accounts.ensureProfileAccount': {result: {data: {...ACCOUNT, userId: 'U1'}}}}, profile).daemon.binding(), local);
  }
});

test('ensureProfileAccount is tried again after 250, 500 and 1000 ms, then asked once as a query', async () => {
  let attempts = 0;
  const flaky = connect({'/trpc/accounts.ensureProfileAccount': () => (++attempts < 3 ? trpcRefusal(500, 'INTERNAL_SERVER_ERROR', 'busy') : {result: {data: ACCOUNT}})});
  assert.deepEqual([(await flaky.daemon.binding()).accountId, flaky.waits], [7, [250, 500]]);

  const down = connect({'/trpc/accounts.ensureProfileAccount': () => trpcRefusal(500, 'INTERNAL_SERVER_ERROR', 'busy'), '/trpc/accounts.resolveProfileAccountByProfile': {result: {data: {...ACCOUNT, id: 11}}}});
  assert.deepEqual([(await down.daemon.binding()).accountId, down.waits, down.requests.filter(request => request.includes('ensureProfileAccount')).length], [11, [250, 500, 1000], 4]);
  assert.match(down.requests.at(-1) ?? '', /^GET \/trpc\/accounts\.resolveProfileAccountByProfile\?input=/);

  const gone = connect({'/trpc/accounts.ensureProfileAccount': () => trpcRefusal(500, 'INTERNAL_SERVER_ERROR', 'busy'), '/trpc/accounts.resolveProfileAccountByProfile': trpcRefusal(404, 'NOT_FOUND', 'No such profile')});
  await assert.rejects(gone.daemon.binding(), /^Error: No such profile$/);
});

test('a plain route is sent with this profile’s account, and its refusal is thrown', async () => {
  const {daemon, requests} = connect({...ensure, '/session/for-chrome/search': [{id: 'a'}], '/session/for-chrome/recents': plainRefusal(404, 'NOT_FOUND')});
  assert.deepEqual(await daemon.get('/session/for-chrome/search', {q: 'a b', limit: '50'}), [{id: 'a'}]);
  assert.equal(requests.at(-1), 'GET /session/for-chrome/search?q=a+b&limit=50&accountId=7 [T1]');
  await assert.rejects(daemon.get('/session/for-chrome/recents', {}), (failure: DaemonError) => failure.code === 'NOT_FOUND' && failure.message === 'NOT_FOUND refused');
});

test('a socket address is given after an authenticated check, with the account and the token as its subprotocol', async () => {
  const {daemon, requests, seen} = connect({...ensure, '/auth/daemon/verify': {ok: true}});
  assert.deepEqual(await daemon.socketAddress('/agents/chat/abc'), {url: 'ws://127.0.0.1:21520/agents/chat/abc?accountId=7', protocol: 'aux.daemon.auth.T1'});
  // A chat's stream names the account that read the chat; a second socket within the verify window reuses the verified token.
  assert.equal((await daemon.socketAddress('/agents/chat/abc', 3)).url, 'ws://127.0.0.1:21520/agents/chat/abc?accountId=3');
  assert.equal(requests.filter(r => r === 'GET /auth/daemon/verify [T1]').length, 1);
  // After the short verify window expires, socketAddress re-verifies cleanly.
  seen.clock += 31_000;
  await daemon.socketAddress('/agents/chat/abc', 3);
  assert.equal(requests.filter(r => r === 'GET /auth/daemon/verify [T1]').length, 2);
});

test('a POST to a plain route carries the account and gives the response as it came', async () => {
  const {daemon, requests, bodies} = connect({'/trpc/accounts.ensureProfileAccount': {result: {data: ACCOUNT}}, '/lasso/transform': new Response('streamed', {status: 200})});
  const response = await daemon.post('/lasso/transform', {text: 'hello'});
  assert.deepEqual([await response.text(), requests.at(-1), bodies.at(-1)], ['streamed', 'POST /lasso/transform?accountId=7 [T1]', {text: 'hello'}]);
});

test('the last good binding is kept, and serves the same profile for a day while the daemon is unreachable', async () => {
  let isDown = false;
  const down = () => (isDown ? Promise.reject(new TypeError('Failed to fetch')) : {result: {data: ACCOUNT}});
  const {daemon, local, seen, setProfile} = connect({'/trpc/accounts.ensureProfileAccount': down, '/trpc/accounts.resolveProfileAccountByProfile': down});
  assert.equal((await daemon.binding()).accountId, 7);
  assert.deepEqual(JSON.parse(local.lastResolvedProfileAccount as string), {accountId: 7, boundAccountId: null, boundUserId: null, profileId: 'P1', validatedAt: START});
  isDown = true;
  seen.clock += 61_000;
  assert.deepEqual(await daemon.binding(), {accountId: 7, browserProfile: {profileId: 'P1', chromiumProfileId: 'C1'}});
  // Another profile, or a day later, has no fallback: the failure is the daemon's.
  setProfile({profileId: 'P2'});
  await assert.rejects(daemon.binding(), TypeError);
  setProfile({profileId: 'P1', chromiumProfileId: 'C1'});
  seen.clock += 24 * 3_600_000;
  await assert.rejects(daemon.binding(), TypeError);
});

test('a refusal from the daemon is not a reason to use the last binding', async () => {
  const {daemon} = connect({'/trpc/accounts.ensureProfileAccount': () => trpcRefusal(500, 'INTERNAL_SERVER_ERROR', 'broken'), '/trpc/accounts.resolveProfileAccountByProfile': () => trpcRefusal(500, 'INTERNAL_SERVER_ERROR', 'broken')}, undefined, {local: {lastResolvedProfileAccount: JSON.stringify({accountId: 7, boundAccountId: null, boundUserId: null, profileId: 'P1', validatedAt: START})}});
  await assert.rejects(daemon.binding(), /broken/);
});

// ---- A daemon that is starting, stalled or asked by many at once (EXT-1, EXT-3, EXT-5, EXT-13)

const LAST = {accountId: 9, boundAccountId: 9, boundUserId: 'U1', profileId: 'P1', validatedAt: START};
const signedIn = {profileId: 'P1', bindingVersion: 1, auxUserId: 'U1', boundUserId: 'U1', boundAccountId: 9};
const starting = () => trpcRefusal(503, 'SERVICE_UNAVAILABLE', 'Daemon startup is still in progress.');

test('a daemon still starting is not a changed account: the last binding serves, and without one the failure is waited out', async () => {
  const kept = connect({'/trpc/accounts.ensureProfileAccount': starting}, signedIn, {local: {lastResolvedProfileAccount: JSON.stringify(LAST)}});
  assert.deepEqual(await kept.daemon.binding(), {accountId: 9, browserProfile: signedIn});
  const none = connect({'/trpc/accounts.ensureProfileAccount': starting}, signedIn);
  await assert.rejects(none.daemon.binding(), (failure: unknown) => isUnreachable(failure));
});

test('pages asking at once share one profile read and one account lookup', async () => {
  const {daemon, requests, seen} = connect(ensure);
  const bindings = await Promise.all(Array.from({length: 10}, () => daemon.binding()));
  assert.deepEqual([new Set(bindings.map(binding => binding.accountId)).size, seen.profileReads, requests.filter(request => request.includes('ensureProfileAccount')).length], [1, 1, 1]);
});

test('the last binding is written when it names another account, or an hour after it was confirmed, not on every lookup', async () => {
  const {daemon, local, seen} = connect(ensure);
  const writes = () => JSON.parse(local.lastResolvedProfileAccount as string).validatedAt;
  await daemon.binding();
  seen.clock += 61_000;
  await daemon.binding();
  assert.equal(writes(), START);
  seen.clock += 3_600_000;
  await daemon.binding();
  assert.equal(writes(), seen.clock);
});

test("a caller's signal on a plain route also gives up working out the binding", async () => {
  const lookup = Promise.withResolvers<(reply: unknown) => void>();
  const {daemon} = connect({'/trpc/accounts.ensureProfileAccount': () => new Promise(resolve => lookup.resolve(resolve))});
  const stop = new AbortController();
  const asked = daemon.get('/session/for-chrome/recents', {}, stop.signal);
  stop.abort(new DOMException('The operation timed out.', 'TimeoutError'));
  await assert.rejects(asked, (failure: unknown) => isUnreachable(failure));
  // The lookup itself goes on for the next caller; it is answered here so the test leaves nothing waiting.
  (await lookup.promise)({result: {data: ACCOUNT}});
});

/** A stand-in clock for the stall check, and a way to let every ready promise chain run. */
async function stallWorld(routes: Record<string, Route>) {
  mock.timers.enable({apis: ['setTimeout']});
  const world = connect(routes);
  const flush = async () => {
    for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve));
  };
  const reads = (path: string, count: number) => {
    const outcomes: unknown[] = Array(count).fill('waiting');
    for (let read = 0; read < count; read++) void world.daemon.query(path).then(() => 'answered', (failure: unknown) => failure).then(value => (outcomes[read] = value));
    return outcomes;
  };
  const probes = () => world.requests.filter(request => request.startsWith('GET /health')).length;
  const tick = async (ms: number) => (mock.timers.tick(ms), flush());
  return {...world, flush, reads, probes, tick};
}
const working = () => new Promise(() => {});

test("the check's window holds an event-bus ping with time to spare, at the daemon's own interval", () => {
  const daemonPing = Number(/PING_MS = (\d+)_(\d+)/.exec(readFileSync(new URL('../../../daemon/src/server/event-socket.ts', import.meta.url), 'utf8'))!.slice(1).join(''));
  assert.equal(EVENT_PING_MS, daemonPing);
  assert.ok(STALL_CHECK_MS > EVENT_PING_MS);
});

test('a read waits while the daemon answers /health, however long its work, and is given up once /health stops answering', async () => {
  try {
    let isAlive = true;
    const {daemon, flush, reads, probes, tick} = await stallWorld({'/trpc/models.providerCliStatus': working, '/trpc/chats.rename': working, '/health': () => (isAlive ? {ok: true} : working())});
    daemon.heard?.();
    const outcomes = reads('models.providerCliStatus', 1);
    void daemon.mutate('chats.rename', {});
    await flush();
    // Two minutes of work on a live daemon: the read waits, asking /health once a check. The mutation is never watched.
    for (let check = 0; check < 6; check++) await tick(STALL_CHECK_MS);
    assert.deepEqual([outcomes[0], probes()], ['waiting', 6]);
    // The daemon stops answering: the next check waits 5 s for /health, then the read fails as not answering yet.
    isAlive = false;
    await tick(STALL_CHECK_MS);
    await tick(5_000);
    assert.ok(isUnreachable(outcomes[0]), String(outcomes[0]));
  } finally {
    mock.timers.reset();
  }
});

test("with the browser's 6 connections held by long reads, /health queued behind them is no stall while the daemon's sockets are heard; one check loop serves them all", async () => {
  try {
    const {daemon, flush, reads, probes, tick} = await stallWorld({'/trpc/models.providerCliStatus': working, '/health': working});
    const outcomes = reads('models.providerCliStatus', 6);
    await flush();
    // The event bus's ping every 15 s: no /health is asked at all.
    for (let second = 0; second < 120; second += 15) {
      daemon.heard?.();
      await tick(15_000);
    }
    assert.deepEqual([outcomes.every(outcome => outcome === 'waiting'), probes()], [true, 0]);
    // The pings stop: the first check with none in its interval asks /health, which waits in the queue. A ping during its
    // 5 s still counts, and a read that starts meanwhile joins the same loop.
    while (probes() === 0) await tick(1_000);
    const late = reads('models.providerCliStatus', 1);
    daemon.heard?.();
    await tick(5_000);
    assert.deepEqual([outcomes.every(outcome => outcome === 'waiting'), probes()], [true, 1]);
    // Nothing at all for an interval and /health's 5 s: one check, and every waiting read fails as not answering yet.
    await tick(STALL_CHECK_MS);
    await tick(5_000);
    assert.equal(probes(), 2);
    assert.ok([...outcomes, ...late].every(outcome => isUnreachable(outcome)), String(outcomes));
  } finally {
    mock.timers.reset();
  }
});

test("a page with no socket of the daemon's (New Tab, the command bar) gives up no read itself: its own limits apply", async () => {
  try {
    const {flush, reads, probes, tick} = await stallWorld({'/trpc/models.listAvailable': working, '/health': working});
    const outcomes = reads('models.listAvailable', 1);
    await flush();
    for (let check = 0; check < 6; check++) await tick(STALL_CHECK_MS);
    assert.deepEqual([outcomes[0], probes()], ['waiting', 0]);
  } finally {
    mock.timers.reset();
  }
});

test('delayed tab work retains its Space for requests and sockets even after a switch', async () => {
  const personal = {profileId: 'P1', spaceId: 'personal', firstSpaceId: 'personal', homeSpaceId: 'personal'};
  const work = {...personal, spaceId: 'work'};
  let current = personal;
  const {daemon, requests} = connect(ensure, undefined, {chatSpace: async target => {
    assert.deepEqual(target, {kind: 'chatSpace', tabId: 23});
    return current;
  }});
  const fromTab = await daemon.forTarget!({tabId: 23});
  current = work;
  assert.deepEqual((await fromTab.binding()).chatSpace, personal);
  assert.deepEqual((await (await daemon.forTarget!({tabId: 23})).binding()).chatSpace, work);
  await fromTab.query('sessions.listPreviewItems', {accountId: 7});
  await fromTab.mutate('sessions.create', {accountId: 7});
  await fromTab.get('/session/for-chrome/search', {q: 'travel'});
  const paths = requests.map(request => request.split(' ')[1]!).filter(path => !path.startsWith('/auth/') && !path.startsWith('/trpc/accounts.'));
  assert.equal(paths.length, 3);
  for (const path of ['/agents/chat/123', '/ws/sessions/123', '/ws/event-bus', '/code/terminal']) paths.push((await fromTab.socketAddress(path)).url);
  for (const path of paths) assert.deepEqual(JSON.parse(new URL(path, 'http://localhost').searchParams.get('chatSpace')!), personal);
});

test('an unavailable browser Space never issues a chat request under the whole account', async () => {
  const {daemon, requests} = connect(ensure, undefined, {chatSpace: async () => ({error: 'No such window'})});
  await assert.rejects(daemon.forTarget!({windowId: 42}), /No such window/);
  await assert.rejects(daemon.query('sessions.list'), /No such window/);
  assert.deepEqual(requests, []);
  assert.equal((await daemon.binding()).accountId, 7, 'worker account maintenance can run without windows');
});
