import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createECDH, createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign, verify} from 'node:crypto';
import {chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {openRemotePqCustody, remotePqCustody, remotePqMessage, remotePqUpgradeAccept, remotePqUpgradeAck, remotePqUpgradeCommit, remotePqUpgradeDigest, remotePqUpgradeOffer, verifyRemotePqIdentity} from './pq-remote.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const fixture = JSON.parse(readFileSync(new URL('../daemon/test/remote-pq-transcript.json', import.meta.url)));
const migration = JSON.parse(readFileSync(new URL('./pq-migration-vector.json', import.meta.url)));
const home = t => {
  const directory = mkdtempSync(path.join(tmpdir(), 'aux-pq-cli-'));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  return directory;
};
const p256 = () => { const pair = createECDH('prime256v1'); pair.generateKeys(); return pair.getPublicKey().toString('base64url'); };
const mlDsa = () => generateKeyPairSync('ml-dsa-65').publicKey.export({format: 'raw-public'}).toString('base64url');
const child = (code, args = []) => new Promise((resolve, reject) => {
  const run = spawn(process.execPath, ['--input-type=module', '-e', code, ...args], {cwd: root});
  let stdout = '', stderr = '';
  run.stdout.on('data', chunk => { stdout += chunk; });
  run.stderr.on('data', chunk => { stderr += chunk; });
  run.on('error', reject);
  run.on('exit', (status, signal) => resolve({status, signal, stdout, stderr}));
});

test('CLI and Mac encode the same exact version 3 signature preimage', () => {
  const fields = {
    role: 'client', clientHello: Buffer.from(fixture.clientHelloUtf8), hostHello: Buffer.from(fixture.hostHelloUtf8),
    clientP256: Buffer.from(fixture.clientP256Hex, 'hex').toString('base64url'),
    hostP256: Buffer.from(fixture.hostP256Hex, 'hex').toString('base64url'),
    accountId: fixture.accountId, scope: fixture.scope, generation: fixture.generation,
  };
  assert.equal(createHash('sha256').update(remotePqMessage(fields)).digest('hex'), fixture.clientMessageSha256);
  assert.equal(createHash('sha256').update(remotePqMessage({...fields, role: 'host'})).digest('hex'), fixture.hostMessageSha256);
  const pair = generateKeyPairSync('ml-dsa-65');
  const signature = sign(null, remotePqMessage(fields), pair.privateKey);
  assert.equal(verifyRemotePqIdentity(fields, pair.publicKey.export({format: 'raw-public'}).toString('base64url'), signature), true);
  assert.equal(verifyRemotePqIdentity({...fields, scope: 'local'}, pair.publicKey.export({format: 'raw-public'}).toString('base64url'), signature), false);
  assert.throws(() => remotePqMessage({...fields, generation: 0}));
});

test('the four migration stages have fixed bytes for a Mac implementation to match', () => {
  const fields = {
    ...migration,
    v2Salt: Buffer.from(migration.v2SaltHex, 'hex'),
    clientNonce: Buffer.from(migration.clientNonceHex, 'hex'),
    hostNonce: Buffer.from(migration.hostNonceHex, 'hex'),
  };
  const [offerDigest, acceptDigest, ackDigest] = ['offer', 'accept', 'ack'].map(name => Buffer.from(migration[`${name}DigestHex`], 'hex'));
  const messages = [
    remotePqUpgradeOffer(fields),
    remotePqUpgradeAccept(fields, offerDigest),
    remotePqUpgradeAck(fields, offerDigest, acceptDigest),
    remotePqUpgradeCommit(fields, offerDigest, acceptDigest, ackDigest),
  ];
  const stageIndex = Buffer.byteLength('Aux remote PQ migration v1\0');
  for (const [index, name] of ['offer', 'accept', 'ack', 'commit'].entries()) {
    assert.equal(messages[index][stageIndex], index + 1);
    assert.equal(createHash('sha256').update(messages[index]).digest('hex'), migration[`${name}MessageSha256`]);
  }
  assert.throws(() => remotePqUpgradeAccept({...fields, relayHostId: randomUUID()}, offerDigest), /Account approval scope/);
  assert.throws(() => remotePqUpgradeCommit(fields, offerDigest, acceptDigest, Buffer.alloc(31)), /digest/);
});

test('every sealed migration control stage binds the previous signed message and fresh session', () => {
  const clientPrivate = createPrivateKey({key: Buffer.alloc(32, 1), format: 'raw-seed', asymmetricKeyType: 'ml-dsa-65'});
  const hostPrivate = createPrivateKey({key: Buffer.alloc(32, 2), format: 'raw-seed', asymmetricKeyType: 'ml-dsa-65'});
  assert.equal(createPublicKey(clientPrivate).export({format: 'raw-public'}).toString('base64url'), migration.clientMlDsa);
  assert.equal(createPublicKey(hostPrivate).export({format: 'raw-public'}).toString('base64url'), migration.hostMlDsa);
  const fields = {...migration, v2Salt: Buffer.from(migration.v2SaltHex, 'hex'),
    clientNonce: Buffer.from(migration.clientNonceHex, 'hex'), hostNonce: Buffer.from(migration.hostNonceHex, 'hex')};
  const offer = remotePqUpgradeOffer(fields), offerSignature = sign(null, offer, clientPrivate);
  const offerDigest = remotePqUpgradeDigest(offer, offerSignature);
  const accept = remotePqUpgradeAccept(fields, offerDigest), acceptSignature = sign(null, accept, hostPrivate);
  const acceptDigest = remotePqUpgradeDigest(accept, acceptSignature);
  const ack = remotePqUpgradeAck(fields, offerDigest, acceptDigest), ackSignature = sign(null, ack, clientPrivate);
  const ackDigest = remotePqUpgradeDigest(ack, ackSignature);
  const commit = remotePqUpgradeCommit(fields, offerDigest, acceptDigest, ackDigest), commitSignature = sign(null, commit, hostPrivate);
  for (const [message, signature, publicKey] of [[offer, offerSignature, createPublicKey(clientPrivate)],
    [accept, acceptSignature, createPublicKey(hostPrivate)], [ack, ackSignature, createPublicKey(clientPrivate)],
    [commit, commitSignature, createPublicKey(hostPrivate)]]) assert.equal(verify(null, message, publicKey, signature), true);
  assert.equal(verify(null, remotePqUpgradeOffer({...fields, v2Salt: Buffer.alloc(32)}), createPublicKey(clientPrivate), offerSignature), false);
  assert.equal(verify(null, remotePqUpgradeAccept({...fields, generation: 8}, offerDigest), createPublicKey(hostPrivate), acceptSignature), false);
  assert.equal(verify(null, remotePqUpgradeAck(fields, Buffer.alloc(32), acceptDigest), createPublicKey(clientPrivate), ackSignature), false);
});

const pairingOf = (own, overrides = {}) => {
  const relayHostId = overrides.relayHostId ?? randomUUID();
  return {deviceId: own, hostId: randomUUID(), relayHostId, accountId: 42, local: false, hostP256: p256(), pairedAt: '2026-12-01T00:00:00.000Z', ...overrides};
};
const proposalFor = (custody, pairing, overrides = {}) => ({hostId: pairing.hostId, deviceId: pairing.deviceId,
  ...(pairing.local ? {} : {relayHostId: pairing.relayHostId}), accountId: pairing.accountId,
  scope: pairing.local ? JSON.stringify(['local', 'incarnation-1', createHash('sha256').update(Buffer.from(pairing.hostP256, 'base64url')).digest('base64url')])
    : JSON.stringify(['incarnation-1', 'user-1', pairing.relayHostId]),
  generation: 7, clientP256: p256(), hostP256: pairing.hostP256,
  clientMlDsa: custody.identity(pairing.deviceId).publicKey.toString('base64url'), hostMlDsa: mlDsa(), ...overrides});
const PROCESS = 'import {remotePqCustody} from "./apps/remote-cli/pq-remote.mjs";const [home,route,facts,proposal,phase]=process.argv.slice(1);'
  + 'const c=remotePqCustody(home),p=c.pairing(route,JSON.parse(facts));';

test('concurrent CLI processes agree on one ML-DSA seed and one pairing instance, all private', async t => {
  const directory = home(t), facts = pairingOf(randomUUID());
  const code = `${PROCESS}console.log(c.identity(p.deviceId).publicKey.toString("base64url"),p.instance)`;
  const runs = await Promise.all(Array.from({length: 6}, () => child(code, [directory, facts.relayHostId, JSON.stringify(facts)])));
  assert.deepEqual(runs.map(run => run.status), Array(6).fill(0), runs.map(run => run.stderr).join('\n'));
  assert.equal(new Set(runs.map(run => run.stdout.trim())).size, 1);
  const custody = remotePqCustody(directory);
  assert.equal(`${custody.identity(facts.deviceId).publicKey.toString('base64url')} 1`, runs[0].stdout.trim());
  const folder = path.join(directory, 'pq-remote');
  assert.equal(lstatSync(folder).mode & 0o777, 0o700);
  for (const name of readdirSync(folder)) assert.equal(lstatSync(path.join(folder, name)).mode & 0o077, 0, name);
  assert.deepEqual(readdirSync(folder).filter(name => name.endsWith('.tmp')), []);
  assert.throws(() => custody.identity('not-a-device'), /device ID/);
});

test('a binding is add-only: the first process wins, and a write killed before or after it lands leaves one whole state', async t => {
  const directory = home(t), facts = pairingOf(randomUUID()), custody = remotePqCustody(directory), pairing = custody.pairing(facts.relayHostId, facts);
  const proposal = proposalFor(custody, pairing), rival = {...proposal, hostMlDsa: mlDsa()};
  const advance = `${PROCESS}c.advance(p,JSON.parse(proposal),phase)`;
  const args = (value, phase) => [directory, facts.relayHostId, JSON.stringify(facts), JSON.stringify(value), phase];
  const runs = await Promise.all([child(advance, args(proposal, 'pending')), child(advance, args(rival, 'pending'))]);
  assert.deepEqual(runs.map(run => run.status).sort(), [0, 1]);
  const accepted = custody.binding(pairing);
  assert.equal(accepted.phase, 'pending');
  const winner = accepted.hostMlDsa === proposal.hostMlDsa ? proposal : rival, loser = winner === proposal ? rival : proposal;
  assert.throws(() => custody.advance(pairing, loser, 'pending'), /changed/);
  assert.throws(() => custody.advance(pairing, loser, 'committed'), /absent/);
  assert.throws(() => custody.advance(pairing, {...winner, relayHostId: randomUUID()}, 'pending'), /Account approval scope/);
  // Killed with its commit written beside the name but not yet linked in: still pending, and nothing half-written is read.
  const killedAt = step => `import fs from "node:fs";import {syncBuiltinESMExports} from "node:module";const real=fs.${step};`
    + `fs.${step}=(...a)=>{${step === 'fsyncSync' ? 'real(...a);if(fs.readdirSync(process.argv[1]+"/pq-remote").some(n=>n.endsWith(".committed.json")))' : ''}process.kill(process.pid,"SIGKILL")};`
    + `syncBuiltinESMExports();const {remotePqCustody}=await import("./apps/remote-cli/pq-remote.mjs");const [home,route,facts,proposal,phase]=process.argv.slice(1);`
    + 'const c=remotePqCustody(home);c.advance(c.pairing(route,JSON.parse(facts)),JSON.parse(proposal),phase)';
  const beforeLink = await child(killedAt('linkSync'), args(winner, 'committed'));
  assert.equal(beforeLink.signal, 'SIGKILL');
  assert.equal(custody.binding(pairing).phase, 'pending');
  // Killed after the link, before the folder's sync: committed, and the same commit again is a no-op.
  const afterLink = await child(killedAt('fsyncSync'), args(winner, 'committed'));
  assert.equal(afterLink.signal, 'SIGKILL');
  assert.equal(custody.binding(pairing).phase, 'committed');
  assert.equal(custody.advance(pairing, winner, 'committed').phase, 'committed');
  assert.equal(custody.advance(pairing, winner, 'pending').phase, 'committed');
});

test('a pairing made again is a new instance with no binding; the old binding stays with its own', t => {
  const directory = home(t), facts = pairingOf(randomUUID()), custody = remotePqCustody(directory);
  const first = custody.pairing(facts.relayHostId, facts), proposal = proposalFor(custody, first);
  custody.advance(first, proposal, 'pending');
  custody.advance(first, proposal, 'committed');
  assert.equal(custody.pairing(facts.relayHostId, facts).instance, 1);
  assert.equal(custody.current(facts.relayHostId, facts).instance, 1);
  const changed = {...facts, pairedAt: '2026-12-02T00:00:00.000Z'};
  assert.equal(custody.current(facts.relayHostId, changed), undefined, 'looking adds nothing');
  assert.equal(custody.current(facts.relayHostId, facts).instance, 1);
  const again = custody.pairing(facts.relayHostId, {...facts, pairedAt: '2026-12-02T00:00:00.000Z'});
  assert.equal(again.instance, 2);
  assert.equal(custody.binding(again), undefined);
  assert.equal(custody.binding(first).phase, 'committed');
  // The pairing from before, restored in pairings.json, is a pairing again: it inherits nothing either.
  assert.equal(custody.pairing(facts.relayHostId, facts).instance, 3);
  assert.equal(custody.binding(custody.pairing(facts.relayHostId, facts)), undefined);
  assert.throws(() => custody.pairing(randomUUID(), facts), /route/);
});

test('local custody scope is exact and bound to the old Mac key', t => {
  const directory = home(t), custody = remotePqCustody(directory), hostId = randomUUID();
  const pairing = custody.pairing(hostId, pairingOf(randomUUID(), {hostId, relayHostId: undefined, local: true}));
  const local = proposalFor(custody, pairing);
  assert.equal(custody.advance(pairing, local, 'pending').scope, local.scope);
  assert.throws(() => custody.advance(pairing, {...local, scope: 'local'}, 'pending'), /stored approval scope/);
  assert.throws(() => custody.advance(pairing, {...local, hostP256: p256()}, 'pending'), /Local approval scope|does not name/);
  assert.throws(() => custody.advance(pairing, {...local, relayHostId: randomUUID()}, 'pending'), /Local approval scope/);
  assert.throws(() => custody.advance(pairing, {...local, hostMlDsa: 'bad'}, 'pending'), /ML-DSA key/);
  assert.throws(() => custody.advance(pairing, {...local, clientMlDsa: mlDsa()}, 'pending'), /device identity/);
});

test('a damaged seed or pairing record is refused, never replaced', t => {
  const directory = home(t), facts = pairingOf(randomUUID()), custody = remotePqCustody(directory);
  custody.identity(facts.deviceId);
  const pairing = custody.pairing(facts.relayHostId, facts);
  const folder = path.join(directory, 'pq-remote'), seedFile = path.join(folder, `identity.${facts.deviceId}.json`);
  const saved = JSON.parse(readFileSync(seedFile, 'utf8'));
  writeFileSync(seedFile, JSON.stringify({...saved, seed: Buffer.alloc(32).toString('base64url')}));
  assert.throws(() => custody.identity(facts.deviceId), /damaged/);
  const pairingFile = readdirSync(folder).find(name => name.startsWith('pairing.'));
  writeFileSync(path.join(folder, pairingFile), `${JSON.stringify(pairing)} `);
  assert.throws(() => custody.pairing(facts.relayHostId, facts), /damaged/);
});

test('a custody folder this user can\'t trust or write is not used, says why, and nothing is left in it', t => {
  const good = home(t);
  assert.ok(openRemotePqCustody(good).custody);
  assert.deepEqual(readdirSync(path.join(good, 'pq-remote')), [], 'the link check leaves nothing');
  const spoiled = (make) => { const directory = home(t); make(path.join(directory, 'pq-remote')); return directory; };
  const open = spoiled(folder => { mkdirSync(folder); chmodSync(folder, 0o755); });
  const readOnly = spoiled(folder => { mkdirSync(folder, {mode: 0o700}); chmodSync(folder, 0o500); });
  const linked = spoiled(folder => symlinkSync(path.join(good, 'pq-remote'), folder));
  const notAFolder = spoiled(folder => writeFileSync(folder, ''));
  const reasons = [[open, /other users can open it \(mode 755\)/], [readOnly, /can't write it/], [linked, /a link/], [notAFolder, /a file is in the way/]];
  for (const [directory, reason] of reasons) {
    const {custody, unusable} = openRemotePqCustody(directory);
    assert.equal(custody, undefined, directory);
    assert.equal(unusable.folder, path.join(directory, 'pq-remote'));
    assert.match(unusable.reason, reason);
  }
  assert.throws(() => remotePqCustody(open), {code: 'PQ_CUSTODY_UNUSABLE'});
});

test('a route\'s Mac key is that of its latest committed binding, whichever instance holds it', t => {
  const directory = home(t), facts = pairingOf(randomUUID()), custody = remotePqCustody(directory);
  assert.equal(custody.hostKey(facts.relayHostId), undefined);
  const first = custody.pairing(facts.relayHostId, facts), proposal = proposalFor(custody, first);
  custody.advance(first, proposal, 'pending');
  assert.equal(custody.hostKey(facts.relayHostId), undefined, 'pending is not bound yet');
  custody.advance(first, proposal, 'committed');
  const resumed = custody.pairing(facts.relayHostId, {...facts, pairedAt: '2026-12-02T00:00:00.000Z'});
  assert.equal(custody.hostKey(facts.relayHostId), proposal.hostMlDsa);
  assert.equal(custody.hostKey(facts.relayHostId, resumed), proposal.hostMlDsa, 'an instance a resume made stays pinned');
});

test('a pairing the Mac approved again is pinned to no earlier binding; instances before and after it are', t => {
  const directory = home(t), facts = pairingOf(randomUUID()), custody = remotePqCustody(directory), route = facts.relayHostId;
  const first = custody.pairing(route, facts), proposal = proposalFor(custody, first);
  custody.advance(first, proposal, 'pending');
  custody.advance(first, proposal, 'committed');
  const repaired = custody.pairing(route, {...facts, pairedAt: '2026-12-02T00:00:00.000Z'});
  assert.equal(custody.hostKey(route, repaired), proposal.hostMlDsa, 'made, not yet approved');
  custody.paired(repaired);
  custody.paired(repaired);
  assert.equal(custody.hostKey(route, repaired), undefined);
  assert.equal(custody.hostKey(route), proposal.hostMlDsa, 'the route as a whole keeps its pin');
  // The pairing from before, restored in pairings.json, is a later instance that no approval made: pinned again.
  const restored = custody.pairing(route, facts);
  assert.equal(custody.hostKey(route, restored), proposal.hostMlDsa);
  // Its own binding pins the re-paired instance once it migrates.
  const again = custody.pairing(route, {...facts, pairedAt: '2026-12-03T00:00:00.000Z'});
  custody.paired(again);
  const next = proposalFor(custody, again);
  custody.advance(again, next, 'pending');
  custody.advance(again, next, 'committed');
  assert.equal(custody.hostKey(route, again), next.hostMlDsa);
  writeFileSync(path.join(directory, 'pq-remote', readdirSync(path.join(directory, 'pq-remote')).find(name => name.startsWith('paired.') && name.endsWith('.2.json'))), '{}');
  assert.throws(() => custody.paired(repaired), /damaged/);
});
