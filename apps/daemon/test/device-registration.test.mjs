import assert from 'node:assert/strict';
import {createHash, generateKeyPairSync} from 'node:crypto';
import {test} from 'node:test';

const {installationIdentities, signingKeyJwk, keyFingerprint} = await import(new URL('../src/auth/device-registration.ts', import.meta.url).href);
const {publicKey} = generateKeyPairSync('ec', {namedCurve: 'prime256v1'});
const point = publicKey.export({format: 'der', type: 'spki'}).subarray(-65), sig = point.toString('base64');
const pq = Buffer.alloc(1952, 7).toString('base64');

test('the registration: fields in order, the key as a JWK, its fingerprint; read once', () => {
  const calls = [];
  const run = command => (calls.push(command), {primary: {scheme: 'p256_v1', sig, kem: 'k'}, local: 'primary'});
  const made = installationIdentities({run, version: '1.2.3', logger: {warn() {}}, platform: 'darwin', name: () => 'Garden Mac'});
  const registration = made.registration('primary');
  assert.deepEqual(Object.keys(registration), ['appVersion', 'deviceName', 'platform', 'installationScheme', 'ikSigPublicKeyJwk', 'ikSigKeyFingerprint', 'sealing']);
  assert.equal(registration.sealing, 1, 'this build seals attachments');
  assert.deepEqual([registration.appVersion, registration.deviceName, registration.platform, registration.installationScheme], ['1.2.3', 'Garden Mac', 'macos', 'p256_v1']);
  assert.deepEqual(registration.ikSigPublicKeyJwk, {kty: 'EC', crv: 'P-256', x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url'), ext: true, key_ops: ['verify']});
  assert.equal(registration.ikSigKeyFingerprint, `sha256:${createHash('sha256').update(point).digest('hex')}`);
  assert.equal(made.registration('primary'), registration);
  assert.equal(made.registration('successor'), null);
  assert.deepEqual([made.identityOf(undefined), made.identityOf(registration.ikSigKeyFingerprint), made.identityOf(keyFingerprint(pq))], ['primary', 'primary', undefined]);
  assert.deepEqual(calls, ['installation-identities'], 'asked once');
});

test('the successor: made by successor-prepare and kept; each identity signs through identity-sign', () => {
  const calls = [];
  const run = (command, input) => {
    calls.push([command, input]);
    if (command === 'identity-sign') return {signature: Buffer.from(input.identity).toString('base64')};
    return {primary: {scheme: 'p256_v1', sig, kem: 'k'}, ...command === 'successor-prepare' ? {successor: {scheme: 'pq_v1', sig: pq, kem: 'k'}} : {}, local: 'primary'};
  };
  const made = installationIdentities({run, version: '1', logger: {warn() {}}, platform: 'darwin', name: () => ''});
  assert.equal(made.registration('successor'), null);
  made.prepare();
  const successor = made.registration('successor');
  assert.deepEqual([successor.installationScheme, successor.ikSigPublicKeyJwk, successor.ikSigKeyFingerprint], ['pq_v1', {kty: 'RAW', alg: 'ML-DSA-65', public_key_b64: pq}, keyFingerprint(pq)]);
  assert.equal(made.identityOf(keyFingerprint(pq)), 'successor');
  assert.equal(made.sign('successor', Buffer.from('m')).toString(), 'successor');
  assert.deepEqual(calls.map(([command]) => command), ['installation-identities', 'successor-prepare', 'identity-sign']);
  assert.deepEqual(calls[2][1], {identity: 'successor', challenge: Buffer.from('m').toString('base64')});
});

test('another scheme as raw; no helper, another platform or a failure is null', () => {
  assert.deepEqual(signingKeyJwk('pq_v1', 'AAAA'), {kty: 'RAW', alg: 'ML-DSA-65', public_key_b64: 'AAAA'});
  assert.equal(installationIdentities({run: undefined, version: '1', logger: {warn() {}}, platform: 'darwin'}).registration('primary'), null);
  assert.equal(installationIdentities({run: () => ({}), version: '1', logger: {warn() {}}, platform: 'linux'}).registration('primary'), null);
  const warnings = [];
  const failing = installationIdentities({run: () => { throw new Error('no helper'); }, version: '1', logger: {warn: message => warnings.push(message)}, platform: 'darwin'});
  assert.equal(failing.registration('primary'), null);
  assert.equal(failing.identityOf(undefined), undefined);
  assert.deepEqual(warnings, ['[accounts] installation-backed device registration unavailable', '[accounts] installation-backed device registration unavailable']);
  assert.deepEqual([failing.held, installationIdentities({run: undefined, version: '1', logger: {warn() {}}, platform: 'darwin'}).held], [true, false]);
});

test('a failed read is not kept: the next use asks again and keeps what it gets', () => {
  let fails = 1, calls = 0;
  const run = () => (calls++, fails-- > 0 ? (() => { throw new Error('Keychain locked'); })() : {primary: {scheme: 'p256_v1', sig}});
  const made = installationIdentities({run, version: '1', logger: {warn() {}}, platform: 'darwin', name: () => ''});
  assert.equal(made.registration('primary'), null);
  assert.equal(made.registration('primary').installationScheme, 'p256_v1');
  made.registration('primary');
  assert.equal(calls, 2);
});
