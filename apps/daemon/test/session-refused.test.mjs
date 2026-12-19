import assert from 'node:assert/strict';
import {test} from 'node:test';
import {TRPCError} from '@trpc/server';
import {plainService} from './helpers.mjs';

await plainService();

const {createCloudAccount, RefreshRefusedError} = await import(new URL('../src/auth/cloud-account.ts', import.meta.url).href);
const {accountActions} = await import(new URL('../src/auth/account-actions.ts', import.meta.url).href);
const {ServiceError} = await import(new URL('../src/auth/service.ts', import.meta.url).href);
const {mapError} = await import(new URL('../src/trpc/core.ts', import.meta.url).href);
const {EventPollClient} = await import('../src/lifecycle/events.ts');
const {sessionSharing} = await import('../src/sync/share.ts');

function signedInSlot() {
  const row = {id: 0, mode: 'cloud', authStatus: 'active', userId: 'u1'};
  let session = {accessToken: 'old', refreshToken: 'r1', expiresAt: 0};
  const registry = {
    reload() {}, getSession: () => session, setSession: (_id, next) => void (session = next), removeSession: (_id, transition) => { transition?.(row); session = undefined; },
    getAccount: () => row, requireAccount: () => row, getAll: () => ({accounts: [row]}), editAccount: (_id, edit) => (edit(row), row),
  };
  return {row, registry};
}

test('a revoked session: the call answers "sign in", the account is paused, and the log says so once', async () => {
  const {row, registry} = signedInSlot(), warned = [];
  const service = {request: async () => { throw new ServiceError(401, 'Refresh token expired or revoked.', 'REFRESH_TOKEN_REVOKED'); }};
  const account = createCloudAccount({registry, service, settings: () => ({get: () => undefined}), logger: {info() {}, warn: message => void warned.push(message), error() {}}});
  const refused = await account.authenticated(0, 'GET', '/sync/key/status').then(() => undefined, error => error);
  assert.ok(refused instanceof RefreshRefusedError);
  assert.deepEqual([refused.code, refused.appCode], ['UNAUTHORIZED', 'ACCESS_TOKEN_INVALID']);
  assert.deepEqual([row.authStatus, row.authPausedReason, registry.getSession(0)], ['paused', 'token_revoked', undefined]);
  assert.equal(warned.length, 1);
  // The tRPC layer answers it as UNAUTHORIZED with its app code, not as an internal error.
  const mapped = mapError(new TRPCError({code: 'INTERNAL_SERVER_ERROR', cause: refused}));
  assert.equal(mapped.code, 'UNAUTHORIZED');
});

test('devices and pending device codes answer their signed-out values when the session is refused during the call', async () => {
  const {registry} = signedInSlot();
  const refusing = {isSignedIn: () => true, authenticated: async () => { throw new RefreshRefusedError('Refresh token expired or revoked.'); }};
  const actions = accountActions({data: {accounts: registry}}, {}, refusing);
  assert.deepEqual(await actions.devices(0), []);
  assert.deepEqual(await actions.deviceCodePending(0), {requests: []});
  // Any other failure is still the caller's.
  const failing = accountActions({data: {accounts: registry}}, {}, {isSignedIn: () => true, authenticated: async () => { throw new Error('boom'); }});
  await assert.rejects(failing.devices(0), /boom/);
});

test('event polls and chat shares replace a recently issued bearer rejected by the service', async t => {
  const {registry} = signedInSlot();
  const refreshes = [];
  const cloud = createCloudAccount({registry, service: {request: async (_method, path, {body}) => {
    assert.equal(path, '/auth/token/refresh');
    refreshes.push(body.refreshToken);
    return {accessToken: `access-${refreshes.length}`, refreshToken: `r${refreshes.length + 1}`, expiresIn: 900};
  }}, settings: () => ({get: () => undefined})});
  assert.equal(await cloud.getValidAccessToken(0), 'access-1');
  assert.equal(await cloud.getValidAccessToken(0, {force: true}), 'access-1', 'a proactive refresh may reuse a recent token');

  const requests = new Map();
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const {pathname} = new URL(url);
    const authorization = new Headers(init.headers).get('authorization');
    const seen = requests.get(pathname) ?? [];
    seen.push(authorization);
    requests.set(pathname, seen);
    if (authorization === 'Bearer access-1') return Response.json({error: {code: 'ACCESS_TOKEN_STALE_CLAIMS'}}, {status: 401});
    assert.equal(authorization, 'Bearer access-2');
    if (pathname === '/events/poll') return Response.json({
      protocol: 'aux-events.poll.v1', cursor: `aux-ev1.${'a'.repeat(64)}`, changed: ['drive'], retryAfterMs: 60_000,
    });
    return Response.json({id: 'shared'});
  });
  const events = [];
  const poll = new EventPollClient({baseUrl: 'https://aux.invalid', isCurrent: () => true, accessToken: () => cloud.accessTokenForRequest(0)});
  poll.subscribe(['drive'], event => events.push(event.type));
  poll.running = true;
  const share = sessionSharing({accessToken: cloud.accessTokenForRequest});
  const [link] = await Promise.all([share.getSharedSessionLink(0, 'chat'), poll.poll()]);
  await poll.stop();

  assert.equal(link.id, 'shared');
  assert.deepEqual(events, ['drive.files-changed']);
  assert.deepEqual(refreshes, ['r1', 'r2']);
  assert.equal(requests.size, 2);
  for (const seen of requests.values()) assert.deepEqual(seen, ['Bearer access-1', 'Bearer access-2']);
});

test('a terminal refusal drains a busy owner once and cannot erase a replacement sign-in', async () => {
  for (const changed of [false, true]) {
    const {registry, row} = signedInSlot();
    let requests = 0, publications = 0;
    const remove = registry.removeSession;
    registry.removeSession = (...args) => {
      if (!publications++) throw Object.assign(Error('busy'), {code:'AUX_MEMORY_ACCOUNT_PUBLICATION_BUSY'});
      remove(...args);
    };
    const cloud = createCloudAccount({registry, settings: () => ({}), service: {request: async () => {
      requests++;
      throw new ServiceError(401, 'Reused', 'REFRESH_TOKEN_COMPROMISED');
    }}, sleep: async () => {
      assert.equal(row.authStatus, 'active');
      assert.equal(registry.getSession(0).refreshToken, 'r1');
      if (changed) registry.setSession(0, {refreshToken:'new', accessToken:'a2', expiresAt: Date.now()+900000});
    }});
    await assert.rejects(cloud.getValidAccessToken(0), RefreshRefusedError);
    assert.equal(requests, 1);
    assert.equal(row.authStatus, changed ? 'active' : 'paused');
    assert.equal(registry.getSession(0)?.refreshToken, changed ? 'new' : undefined);
  }
});

test('proof recovery commits before spending the successor and never returns expired access', async () => {
  const {registry} = signedInSlot();
  registry.getSession(0).attemptKey = Buffer.alloc(32,5).toString('base64url');
  const challenge = 'd'.repeat(64), calls = [];
  let pending = true;
  registry.sessionSavePending = () => pending;
  const set = registry.setSession;
  registry.setSession = (id, tokens) => { set(id,tokens); return !pending; };
  const identities = {held:true, identityOf: () => 'primary', registration: () => ({platform:'macos'}),
    sign(key, data) {
      assert.equal(key, 'primary');
      assert.equal(data.toString(), 'aux.rotation-recovery.v1\0'+challenge);
      return Buffer.from('signed');
    }};
  const cloud = createCloudAccount({registry, identities, settings: () => ({}), service: {request: async (_method,_path,{body,sealed}) => {
    if (_path === '/auth/token/continue') {
      assert.equal(sealed, true);
      assert.equal(body.refreshToken, 'r2');
      throw new ServiceError(404, 'Older deployment');
    }
    calls.push(body);
    if (body.refreshToken === 'r2') {
      assert.equal(registry.getSession(0).refreshToken,'r2');
      return {accessToken:'live',refreshToken:'r3',expiresIn:900};
    }
    assert.equal(body.recoveryVersion,1);
    if (!body.proof) throw new ServiceError(409,'Sign','ROTATION_PROOF_REQUIRED',{challenge});
    assert.equal(sealed,true);
    assert.equal(body.attempt,calls[0].attempt);
    return {recovered:true,accessToken:'expired',refreshToken:'r2',expiresIn:0};
  }}});
  await assert.rejects(cloud.getValidAccessToken(0), /secure storage/);
  assert.equal(calls.length,2);
  pending = false;
  assert.equal(await cloud.getValidAccessToken(0),'live');
  assert.deepEqual(calls.map(call => call.refreshToken),['r1','r1','r2']);
});
