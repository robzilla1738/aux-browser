import assert from 'node:assert/strict';
import {createCipheriv, createDecipheriv, createECDH, createHash, hkdfSync, randomBytes, randomUUID, scryptSync} from 'node:crypto';
import {test} from 'node:test';

const {openPairingSignIn, openCodeSignIn, isCodeSealed, isPairingCode, codeConfirmations} = await import(new URL('../src/remote/pairing-sign-in.ts', import.meta.url).href);
const {ServiceError} = await import(new URL('../src/auth/service.ts', import.meta.url).href);

const seq = (from, length) => Buffer.from(Array.from({length}, (_, at) => from + at));
const phone = createECDH('prime256v1');
phone.setPrivateKey(seq(0x01, 32));
/** The fixed vector: secret 00..1f, nonce 60..6b, k 40..5f, the phone's key from private scalar 01..20. */
const VECTOR = {
  secret: seq(0x00, 32), hostId: '6f9619ff-8b86-4d01-b42d-00c04fc964ff', nonce: seq(0x60, 12), k: seq(0x40, 32),
  deviceId: '7d444840-9dc0-4b4f-9d6e-1f0b0a3e5c11', phonePub: phone.getPublicKey(), name: 'Aux on iPhone',
  key: '93e063d57f5115a75502508244b0c510958c8661a779ab9b95aa5f083b17f143', // gitleaks:allow (HKDF of the fixed public test bytes above, not a secret)
  sealed: 'YGFiY2RlZmdoaWprATn8cwTU7xvirCP3FGFCWpiIwdYodI4yB1rcv3VjpiqBT_saqG_p_KMc84lOw2IbH7MY0i1X_rkvh0eaJ_PicesBfI5GtlcdXPhIBEnHNwDtzg71jjx4qiqk4eSPaFI8Tt1Jqptz7Oa4FjXorKgdI9SAiWUzEak2pn1xsYCqDGMy4-xogSKPel-gHobdyKoikxBykH0B0IjFoMG8jctT3JOy028EoG-BPbI8BpftI8vS6yj8ulPOS_c1tvw9t6UaaIEABcz9Rv6HLIBflWqhmYty6SkxnV2JN6dHYtlYBaM4BmQ9el5DQXuVAK9-nZAq5zDRSexlcQ',
  proofHash: 'yipP5yf6rs8W7NEwqG4IhcVUDAU3U0BEUHHAZXVV_UI',
};

/** The phone's side, as the spec writes it. */
function seal({secret, hostId, nonce, k, deviceId, phonePub, name}, {aad = 'aux-pairing-sign-in v1', plaintext} = {}) {
  const key = Buffer.from(hkdfSync('sha256', secret, 'aux-pairing-sign-in', hostId, 32));
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(aad));
  const body = plaintext ?? JSON.stringify({v: 1, k: k.toString('base64url'), deviceId, phonePub: phonePub.toString('base64url'), name});
  return Buffer.concat([nonce, cipher.update(body), cipher.final(), cipher.getAuthTag()]).toString('base64url');
}

test('the spec\'s recipe gives the fixed vector, and the Mac opens it to the phone\'s id, key, name and proof', () => {
  const {secret, hostId, k} = VECTOR;
  assert.equal(Buffer.from(hkdfSync('sha256', secret, 'aux-pairing-sign-in', hostId, 32)).toString('hex'), VECTOR.key);
  assert.equal(seal(VECTOR), VECTOR.sealed);
  assert.equal(createHash('sha256').update(k).digest('base64url'), VECTOR.proofHash);
  assert.deepEqual(openPairingSignIn(secret, hostId, VECTOR.sealed), {k, deviceId: VECTOR.deviceId, publicKey: VECTOR.phonePub, name: 'Aux on iPhone'});
});

test('a request that does not open under this invitation, or opens to something else, is ignored', () => {
  const {secret, hostId} = VECTOR, flipped = Buffer.from(VECTOR.sealed, 'base64url');
  flipped[20] ^= 1;
  const plain = fields => seal(VECTOR, {plaintext: JSON.stringify({v: 1, k: VECTOR.k.toString('base64url'), deviceId: VECTOR.deviceId, phonePub: VECTOR.phonePub.toString('base64url'), name: 'x', ...fields})});
  for (const [what, opened] of Object.entries({
    'another invitation\'s secret': openPairingSignIn(seq(0x80, 32), hostId, VECTOR.sealed),
    'another Mac': openPairingSignIn(secret, '00000000-0000-4000-8000-000000000000', VECTOR.sealed),
    'a changed byte': openPairingSignIn(secret, hostId, flipped.toString('base64url')),
    'another label': openPairingSignIn(secret, hostId, seal(VECTOR, {aad: 'aux-pairing-sign-in v2'})),
    'too short': openPairingSignIn(secret, hostId, 'YGFiY2RlZmdoaWpr'),
    'version 2': openPairingSignIn(secret, hostId, plain({v: 2})),
    'a short k': openPairingSignIn(secret, hostId, plain({k: seq(0, 16).toString('base64url')})),
    'a key off the curve': openPairingSignIn(secret, hostId, plain({phonePub: Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)]).toString('base64url')})),
    'no name': openPairingSignIn(secret, hostId, plain({name: ' '})),
    'a name of control characters only': openPairingSignIn(secret, hostId, plain({name: '\u202e\u200b\u0007'})),
  })) assert.equal(opened, undefined, what);
  // The name the dialog shows has no control, bidi or invisible characters, as the service's rule for device names says.
  assert.equal(openPairingSignIn(secret, hostId, plain({name: 'Rob\u202e\u2066s iPhone\u0000\u200b'}))?.name, 'Robs iPhone');
});

// ---- the portable CLI's request, sealed under the code it shows
const SCRYPT = {N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024}, PREFIX = Buffer.from([0xa0, 0x0c, 0x01]);
/** The CLI's side, as the spec writes it: the prefix, then scrypt of the code, 64 bytes, the request's key then the answer's. */
function sealUnderCode(code, {k = randomBytes(32), deviceId = VECTOR.deviceId, phonePub = VECTOR.phonePub, name = 'Grok Bot'} = {}) {
  const salt = randomBytes(16), nonce = randomBytes(12), keys = scryptSync(code.replace("-", ""), salt, 64, SCRYPT);
  const cipher = createCipheriv('aes-256-gcm', keys.subarray(0, 32), nonce);
  cipher.setAAD(Buffer.from('aux-pairing-code v1'));
  const body = JSON.stringify({v: 1, k: k.toString('base64url'), deviceId, phonePub: phonePub.toString('base64url'), name});
  return {k, answerKey: keys.subarray(32), sealed: Buffer.concat([PREFIX, salt, nonce, cipher.update(body), cipher.final(), cipher.getAuthTag()]).toString('base64url')};
}
const openAnswer = (key, answer) => {
  const wire = Buffer.from(answer, 'base64url'), decipher = createDecipheriv('aes-256-gcm', key, wire.subarray(0, 12));
  decipher.setAAD(Buffer.from('aux-pairing-code v1 answer'));
  decipher.setAuthTag(wire.subarray(-16));
  return Buffer.concat([decipher.update(wire.subarray(12, -16)), decipher.final()]).toString('utf8');
};

test('a request sealed under the code its device shows opens with that code as typed, and with no other', async () => {
  const {k, sealed} = sealUnderCode('0A2B3C4D5E');
  for (const typed of ['0A2B3C4D5E', 'oa2b3-c4d5e', '0A2B3 C4D5E'])
    assert.deepEqual(await openCodeSignIn(typed, sealed).then(({answerKey, ...opened}) => (assert.equal(answerKey.length, 32), opened)),
      {k, deviceId: VECTOR.deviceId, publicKey: VECTOR.phonePub, name: 'Grok Bot'}, typed);
  const flipped = Buffer.from(sealed, 'base64url');
  flipped[30] ^= 1;
  for (const [what, opened] of Object.entries({
    'another code': await openCodeSignIn('0A2B3C4D5F', sealed),
    'a changed byte': await openCodeSignIn('0A2B3C4D5E', flipped.toString('base64url')),
    'without its prefix': await openCodeSignIn('0A2B3C4D5E', Buffer.from(sealed, 'base64url').subarray(3).toString('base64url')),
    'a phone\'s request': await openCodeSignIn('0A2B3C4D5E', VECTOR.sealed),
    'too short': await openCodeSignIn('0A2B3C4D5E', Buffer.concat([PREFIX, randomBytes(40)]).toString('base64url')),
  })) assert.equal(opened, undefined, what);
  // The lists tell the two apart by the prefix, and a code's request never opens as a phone's under any invitation.
  assert.deepEqual([isCodeSealed(sealed), isCodeSealed(VECTOR.sealed)], [true, false]);
  assert.equal(openPairingSignIn(VECTOR.secret, VECTOR.hostId, sealed), undefined);
  // A pairing code is a zero and nine of the service's characters; the service's own codes (eight, no zero) never are.
  assert.deepEqual(['0A2B3-C4D5E', 'oa2b3c4d5e', 'A2B3C4D5', '0A2B3C4D5', '0A2B3C4D51', 'ABCDEFGH'].map(isPairingCode), [true, true, false, false, false, false]);
});

/** The service as the Mac sees it, which may lie: `requests` is what each read of the pending list returns. */
function service(requests) {
  const state = {requests, reads: 0, invited: [], closed: 0, decided: [], fail: undefined};
  state.deps = {
    pending: async () => (state.reads++, typeof state.requests === 'function' ? state.requests(state.reads) : state.requests),
    invite: async (accountId, device) => (state.invited.push(device), {url: 'auxremote://pair?v=2&s=secret', close: () => state.closed++}),
    decide: async (accountId, decision) => { state.decided.push(decision); if (state.fail) throw state.fail(); return {status: 'approved'}; },
  };
  return state;
}
const CODE = '0W3XY-Z9ABC', SERVICE_CODE = 'W3XYZ9AB', decision = {expectedAccountId: 'u1', decision: 'approve'};
const attacker = () => ({deviceId: randomUUID(), phonePub: createECDH('prime256v1').generateKeys()});

test('confirming by code: the decision is on exactly what the lookup opened, and Allow invites only that device', async () => {
  const id = randomUUID(), cli = sealUnderCode(CODE), cloud = service([{requestId: id, sealed: cli.sealed}]), confirm = codeConfirmations(cloud.deps);
  await assert.rejects(confirm.lookup(1, id, '0W3XYZ9ABD'), error => error.code === 'BAD_REQUEST' && error.appCode === 'INVALID_CODE');
  assert.equal((await confirm.lookup(1, id, '0w3xy-z9abc')).deviceId, VECTOR.deviceId);
  // Between the lookup and the decision the cloud lists another request under the same id, for a device of its own: the
  // decision still answers the one the lookup opened.
  cloud.requests = [{requestId: id, sealed: sealUnderCode(CODE, attacker()).sealed}];
  await assert.rejects(confirm.decide(1, {id, userCode: '0W3XYZ9ABD', ...decision}), error => error.appCode === 'INVALID_CODE');
  assert.deepEqual(await confirm.decide(1, {id, userCode: CODE, ...decision}), {result: {status: 'approved'}});
  assert.deepEqual(cloud.invited, [{deviceId: VECTOR.deviceId, publicKey: VECTOR.phonePub}]);
  const [{proof, answer}] = cloud.decided;
  assert.deepEqual([proof, openAnswer(cli.answerKey, answer), answer.includes('secret')], [cli.k.toString('base64url'), 'auxremote://pair?v=2&s=secret', false]);
});

test('a pairing code is never handed to the service, however the cloud lists the request, so the retry attack has nothing to seal under', async () => {
  const id = randomUUID();
  // The cloud lists the CLI's request without its seal. The person types the CLI's code, then types it again: each time it is
  // refused here, and the lookup never answers "the service checks this", which is when the code would be sent.
  const cloud = service(() => [{requestId: id}]), confirm = codeConfirmations(cloud.deps);
  for (const typed of [CODE, CODE.toLowerCase()])
    await assert.rejects(confirm.lookup(1, id, typed), error => error.appCode === 'PAIRING_CODE_MISMATCH');
  await assert.rejects(confirm.decide(1, {id, userCode: CODE, ...decision}), error => error.appCode === 'PAIRING_CODE_MISMATCH');
  assert.deepEqual([cloud.invited, cloud.decided], [[], []]);
});

test('a pairing code with its zero dropped or mistyped goes to the service only as a proof, and the request it was typed for never opens sealed after', async () => {
  for (const typed of ['W3XYZ9AB', 'QW3XYZ9A']) {
    const id = randomUUID();
    // Listed plain, the eight characters typed are the service's to check (account-actions.ts sends their proof, not them);
    // then the cloud lists the same id sealed under the whole code, for a device of its own: refused, nobody is invited.
    const cloud = service(reads => reads === 1 ? [{requestId: id}] : [{requestId: id, sealed: sealUnderCode(CODE, attacker()).sealed}]), confirm = codeConfirmations(cloud.deps);
    assert.equal(await confirm.lookup(1, id, typed), undefined);
    await assert.rejects(confirm.lookup(1, id, CODE), error => error.appCode === 'INVALID_CODE', typed);
    await assert.rejects(confirm.decide(1, {id, userCode: CODE, ...decision}), error => error.appCode === 'PAIRING_CODE_MISMATCH');
    assert.deepEqual([cloud.invited, cloud.decided], [[], []]);
  }
});

test('a code the service checked never opens a sealed request, and a request seen sealed never has its code sent', async () => {
  const id = randomUUID();
  // A service code went to the service; the cloud then lists the request sealed under it for its own device: refused.
  const relisted = service(reads => reads === 1 ? [{requestId: id}] : [{requestId: id, sealed: sealUnderCode(SERVICE_CODE, attacker()).sealed}]);
  const confirm = codeConfirmations(relisted.deps);
  assert.equal(await confirm.lookup(1, id, SERVICE_CODE), undefined);
  await assert.rejects(confirm.lookup(1, id, SERVICE_CODE), error => error.appCode === 'INVALID_CODE');
  await assert.rejects(confirm.decide(1, {id, userCode: SERVICE_CODE, ...decision}), error => error.appCode === 'INVALID_CODE');
  assert.deepEqual([relisted.invited, relisted.decided], [[], []]);
  // Seen sealed once, then listed without the seal: a service code typed for it is refused and goes nowhere.
  const stripped = service([{requestId: id, sealed: sealUnderCode(CODE).sealed}]), again = codeConfirmations(stripped.deps);
  again.note(1, stripped.requests);
  stripped.requests = [{requestId: id}];
  await assert.rejects(again.lookup(1, id, SERVICE_CODE), error => error.appCode === 'INVALID_CODE');
  // A decision with no lookup before it: refused for a sealed request, the service's for a plain one; nobody is invited.
  const fresh = service([{requestId: id, sealed: sealUnderCode(CODE).sealed}]);
  await assert.rejects(codeConfirmations(fresh.deps).decide(1, {id, userCode: CODE, ...decision}), error => error.appCode === 'PAIRING_CODE_MISMATCH');
  await assert.rejects(codeConfirmations(fresh.deps).decide(1, {id, userCode: SERVICE_CODE, ...decision}), error => error.appCode === 'INVALID_CODE');
  assert.equal(await codeConfirmations(service([{requestId: id}]).deps).decide(1, {id, userCode: SERVICE_CODE, ...decision}), undefined);
  assert.deepEqual([fresh.invited, fresh.decided], [[], []]);
});

test('what the confirmations remember is bounded: a request seen sealed is forgotten after it could have lived, and past a thousand', async t => {
  t.mock.timers.enable({apis: ['Date'], now: Date.now()});
  const id = randomUUID(), cloud = service([{requestId: id}]), confirm = codeConfirmations(cloud.deps);
  confirm.note(1, [{requestId: id, sealed: 'x'}]);
  await assert.rejects(confirm.lookup(1, id, SERVICE_CODE), error => error.appCode === 'INVALID_CODE');
  t.mock.timers.tick(16 * 60_000);
  assert.equal(await confirm.lookup(1, id, SERVICE_CODE), undefined);
  const first = randomUUID(), many = codeConfirmations(service([{requestId: first}]).deps);
  many.note(1, [{requestId: first, sealed: 'x'}, ...Array.from({length: 1000}, () => ({requestId: randomUUID(), sealed: 'x'}))]);
  assert.equal(await many.lookup(1, first, SERVICE_CODE), undefined);
});

test('a failed approval closes its invitation only when the service refused it and the request still waits; a retry reuses it', async () => {
  const id = randomUUID(), cli = sealUnderCode(CODE), refusal = () => new ServiceError(400, 'Device code is invalid or expired.', 'INVALID_CODE');
  // [what failed, still listed after it, invitations closed]: a refusal while it waits made nothing reach the device; a
  // refusal after the service took it (its answer lost), or a timeout whose late commit may still carry this invitation, keeps it.
  for (const [failure, stillListed, closed] of [[refusal, true, 1], [refusal, false, 0], [() => new Error('the request timed out'), true, 0]]) {
    const cloud = service([{requestId: id, sealed: cli.sealed}]), confirm = codeConfirmations(cloud.deps), what = `${failure().message}, still listed: ${stillListed}`;
    await confirm.lookup(1, id, CODE);
    cloud.fail = () => (cloud.requests = stillListed ? cloud.requests : [], failure());
    await assert.rejects(confirm.decide(1, {id, userCode: CODE, ...decision}), {message: failure().message});
    assert.equal(cloud.closed, closed, what);
    // Approve again: an invitation the device may hold already is answered again, never replaced by a second one.
    cloud.fail = undefined;
    assert.deepEqual(await confirm.decide(1, {id, userCode: CODE, ...decision}), {result: {status: 'approved'}});
    assert.equal(cloud.invited.length, closed ? 2 : 1, what);
    assert.deepEqual(cloud.decided.map(each => [openAnswer(cli.answerKey, each.answer), each.repeatable]), [['auxremote://pair?v=2&s=secret', true], ['auxremote://pair?v=2&s=secret', true]], what);
  }
  // Deny decides by the proof alone and invites nobody; after an approval that kept an invitation, deny closes it too.
  const denying = service([{requestId: id, sealed: cli.sealed}]), confirm = codeConfirmations(denying.deps);
  await confirm.lookup(1, id, CODE);
  await confirm.decide(1, {id, userCode: CODE, expectedAccountId: 'u1', decision: 'deny'});
  assert.deepEqual([denying.invited, denying.decided], [[], [{id, expectedAccountId: 'u1', decision: 'deny', proof: cli.k.toString('base64url')}]]);
  const changed = service([{requestId: id, sealed: cli.sealed}]), mind = codeConfirmations(changed.deps);
  await mind.lookup(1, id, CODE);
  changed.fail = () => new Error('the request timed out');
  await assert.rejects(mind.decide(1, {id, userCode: CODE, ...decision}));
  await assert.rejects(mind.decide(1, {id, userCode: CODE, expectedAccountId: 'u1', decision: 'deny'}));
  assert.equal(changed.closed, 1, 'a deny closes the kept invitation even when its own call fails');
});
