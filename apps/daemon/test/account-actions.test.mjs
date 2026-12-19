import assert from 'node:assert/strict';
import {scryptSync} from 'node:crypto';
import {test} from 'node:test';

const {accountActions, GOOGLE_UNAVAILABLE} = await import(new URL('../src/auth/account-actions.ts', import.meta.url).href);

function world({signedIn = true, replies = {}} = {}) {
  const rows = new Map([[0, {id: 0, mode: signedIn ? 'cloud' : 'local', authStatus: 'active', userId: signedIn ? 'u1' : undefined, name: 'Old'}]]), sent = [], removed = [];
  const accounts = {
    requireAccount: id => {
      if (!rows.has(id)) throw Object.assign(new Error('Account not found'), {code: 'NOT_FOUND'});
      return structuredClone(rows.get(id));
    },
    editAccount: (id, edit) => (edit(rows.get(id)), structuredClone(rows.get(id))),
    removeSession: id => removed.push(['session', id]),
    clearProfileBindingsForAccount: id => removed.push(['bindings', id]),
    getCurrentAccountId: () => 0,
  };
  const account = {
    isSignedIn: id => rows.get(id)?.mode === 'cloud',
    authenticated: async (id, method, path, body) => (sent.push([method, path, body]), replies[`${method} ${path}`]),
  };
  return {rows, sent, removed, actions: accountActions({data: {accounts}}, {}, account)};
}
const refusal = promise => promise.then(() => 'answered', error => [error.code, error.message, error.appCode]);

test('a local account answers without asking the service (3.7)', async () => {
  const {actions, sent} = world({signedIn: false});
  assert.deepEqual(await actions.devices(0), []);
  assert.deepEqual(await actions.deviceCodePending(0), {requests: []});
  assert.deepEqual(await refusal(actions.updateProfile(0, 'New')), ['UNAUTHORIZED', 'Sign in to continue.', 'ACCESS_TOKEN_INVALID']);
  assert.deepEqual(await refusal(actions.signOutDevice(0, 'd1')), ['UNAUTHORIZED', 'Sign in to continue.', 'ACCESS_TOKEN_INVALID']);
  assert.deepEqual(await refusal(actions.deleteAccount(0)), ['UNAUTHORIZED', 'Sign in to continue.', undefined], 'no app code');
  assert.deepEqual(sent, []);
});

test('devices, a name, and the device-code approval go to the service', async () => {
  const {actions, sent, rows} = world({replies: {
    'GET /auth/devices': {devices: [{id: 'd1', deviceName: 'MacBook', ikSigKeyFingerprint: 'fp-secret'}]},
    'POST /auth/me': {userId: 'u1', name: 'New', email: 'a@b.c', plan: 'free', profileUrl: null, onboardingCompletedAt: null, features: []},
    'POST /auth/device-code/lookup': {id: 'r1', deviceName: 'aux CLI', email: 'a@b.c', accountId: 'u1'},
    'POST /auth/device-code/decide': {status: 'approved'},
  }});
  assert.deepEqual(await actions.devices(0), [{id: 'd1', deviceName: 'MacBook', isCurrent: false}]);
  assert.equal((await actions.updateProfile(0, 'New')).name, 'New');
  assert.equal(rows.get(0).name, 'New', 'this Mac\'s copy too');
  assert.deepEqual(await actions.deviceCodeLookup(0, {id: 'r1', userCode: 'ABCD-EFGH'}), {requestId: 'r1', deviceName: 'aux CLI', email: 'a@b.c', userId: 'u1'});
  assert.deepEqual(await actions.deviceCodeDecide(0, {id: 'r1', userCode: 'ABCD-EFGH', expectedAccountId: 'u1', decision: 'approve'}), {status: 'approved'});
  await actions.signOutDevice(0, 'd 2');
  assert.deepEqual(sent.map(([method, path]) => `${method} ${path}`), ['GET /auth/devices', 'POST /auth/me', 'POST /auth/device-code/lookup', 'POST /auth/device-code/decide', 'POST /auth/devices/d%202/signout']);
  // The service gets the code's proof, never the code: scrypt of it as the service reads it, salted with the request's id and
  // a fresh nonce of this Mac's for each proof.
  const proofOf = nonce => scryptSync('ABCDEFGH', `aux-device-code-v2:r1:${nonce}`, 32, {N: 2 ** 14, r: 8, p: 1, maxmem: 32 * 1024 * 1024}).toString('base64url');
  const [looked, decided] = [sent[2][2], sent[3][2]];
  assert.deepEqual([Object.keys(looked).sort(), looked.codeProof, decided.codeProof, decided.accountId, decided.decision],
    [['codeNonce', 'codeProof', 'id'], proofOf(looked.codeNonce), proofOf(decided.codeNonce), 'u1', 'approve']);
  assert.match(looked.codeNonce, /^[A-Za-z0-9_-]{22}$/);
  assert.notEqual(looked.codeNonce, decided.codeNonce);
});

test('whatever is typed for a code the service issued, a pairing code with its zero dropped or mistyped included, the service gets nothing of it', async () => {
  const {actions, sent} = world({replies: {'POST /auth/device-code/lookup': {id: 'r1', deviceName: 'x', email: 'a@b.c', accountId: 'u1'}, 'POST /auth/device-code/decide': {status: 'approved'}}});
  const pairingCode = '0W3XYZ9ABC';
  for (const typed of ['W3XYZ9AB', 'QW3XYZ9A', '0W3XY-Z9ABC', 'garbage!']) {
    await actions.deviceCodeLookup(0, {id: 'r1', userCode: typed});
    await actions.deviceCodeDecide(0, {id: 'r1', userCode: typed, expectedAccountId: 'u1', decision: 'approve'});
  }
  const wire = JSON.stringify(sent), windows = code => Array.from({length: code.length - 3}, (_, at) => code.slice(at, at + 4));
  for (const typed of [pairingCode, 'W3XYZ9AB', 'QW3XYZ9A', 'garbage']) for (const part of windows(typed)) assert.ok(!wire.includes(part), `${part} of ${typed} reached the service`);
  assert.ok(sent.every(([, , body]) => !('userCode' in body) && /^[A-Za-z0-9_-]{43}$/.test(body.codeProof) && /^[A-Za-z0-9_-]{22}$/.test(body.codeNonce)));
});

test('deleting the account: the service first, then the slot is local again with its data and its user', async () => {
  const {actions, sent, removed, rows} = world();
  assert.deepEqual(await actions.deleteAccount(0), {accountId: 0, currentAccountId: 0});
  assert.deepEqual(sent.map(([method, path]) => `${method} ${path}`), ['DELETE /auth/me']);
  assert.deepEqual(removed, [['session', 0], ['bindings', 0]]);
  assert.deepEqual([rows.get(0).mode, rows.get(0).userId], ['local', 'u1']);
});

test('annotateDevices matches current session by JWT sid, falls back to ikSigKeyFingerprint, and strips fingerprints', async () => {
  const {annotateDevices, tokenSessionId} = await import(new URL('../src/auth/account-actions.ts', import.meta.url).href);
  const jwt = payload => `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.sig`;
  assert.equal(tokenSessionId(jwt({sid: 'dev-2'})), 'dev-2');
  assert.equal(tokenSessionId('not-a-jwt'), undefined);
  const raw = [
    {id: 'dev-1', deviceName: 'Old Mac', ikSigKeyFingerprint: 'fp-1'},
    {id: 'dev-2', deviceName: 'This Mac', ikSigKeyFingerprint: 'fp-2'},
  ];
  assert.deepEqual(annotateDevices(raw, {sessionId: 'dev-2', fingerprint: 'fp-1'}), [
    {id: 'dev-1', deviceName: 'Old Mac', isCurrent: false},
    {id: 'dev-2', deviceName: 'This Mac', isCurrent: true},
  ], 'sid match takes precedence over fingerprint and strips ikSigKeyFingerprint');
  assert.deepEqual(annotateDevices(raw, {sessionId: 'unmatched', fingerprint: 'fp-1'}), [
    {id: 'dev-1', deviceName: 'Old Mac', isCurrent: true},
    {id: 'dev-2', deviceName: 'This Mac', isCurrent: false},
  ], 'falls back to ikSigKeyFingerprint when sid does not match');
});

test('Google sign-in is refused by name', () => {
  assert.deepEqual([GOOGLE_UNAVAILABLE().code, GOOGLE_UNAVAILABLE().appCode], ['NOT_FOUND', 'SIGN_IN_METHOD_UNAVAILABLE']);
});
