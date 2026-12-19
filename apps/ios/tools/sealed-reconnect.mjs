// Run after "swift test --package-path Packages/AuxKit". Only the synthetic update
// outcomes use disk. The direct peer and the phone use throwaway keys in memory.
import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdirSync, mkdtempSync} from 'node:fs';
import path from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';

const mac = path.resolve(import.meta.dirname, '../../..');
const ios = path.dirname(import.meta.dirname);
const load = file => import(pathToFileURL(path.join(mac, file)));
const remote = name => load('apps/daemon/src/remote/' + name + '.ts');
const {startDirectServer} = await remote('direct-server');
const {newIdentity} = await remote('sealed-session');
const {remotePqMacCustody} = await remote('pq-custody');
const {createUpdateJobs} = await load('apps/daemon/src/namespaces/updates.ts');
const {createPtyInput} = await load('vendor/aux-daemon/namespaces/code-pty-sidecar.mjs');

const build = path.join(ios, 'build');
mkdirSync(build, {recursive: true});
const root = mkdtempSync(path.join(build, 'sealed-reconnect-'));
const executable = path.join(root, 'SealedReconnect');
const kit = path.join(ios, 'Packages/AuxKit');
const modules = path.join(kit, '.build/debug');
console.log('Node', process.version);
execFileSync('xcrun', ['swiftc', '-swift-version', '6', '-parse-as-library', '-I', modules, '-L', modules,
  '-lAuxCore', '-lAuxRemote', '-lAuxLink', path.join(kit, 'Tests/AuxRemoteTests/Support.swift'),
  path.join(import.meta.dirname, 'SealedReconnect.swift'), '-o', executable], {stdio: 'inherit'});

const host = newIdentity(randomUUID()), phone = newIdentity(randomUUID()), relay = randomUUID();
const values = new Map();
const custody = remotePqMacCustody({
  read: key => values.get(key),
  add(key, value) {
    if (values.has(key)) return values.get(key) === value ? 'same' : 'changed';
    values.set(key, value);
    return 'added';
  },
});
const scope = JSON.stringify(['incarnation-1', 'synthetic', relay]);
const jobs = createUpdateJobs({
  boundary: {sync: work => work()},
  data: {paths: {accountRoot: id => path.join(root, String(id))}},
  bus: {emit: async () => {}},
});
const finish = Promise.withResolvers();
const written = [];
const pty = createPtyInput(data => written.push(data));
const terminal = 2 ** 47 - 3;
let starts = 0, batches = 0, segmented = false, dropped = false, marked = false;
const server = await startDirectServer({
  host,
  postQuantum: {custody, relayHostId: id => id === 1 ? relay : undefined, mark() { marked = true; }},
  async approved(accountId, id) {
    assert.equal(id, phone.id);
    return {accountId, generation: 1, publicKey: phone.publicKey, ...accountId === 1 ? {scope, pq: marked} : {}};
  },
  acceptPeer: address => address === '127.0.0.1',
  openLocal: () => assert.fail('Unexpected WebSocket'),
  async call(accountId, procedure, input) {
    if (accountId === 2) {
      if (procedure === 'updates.status') return {};
      assert.equal(procedure, 'updates.updateAllClis');
      assert.equal(input.async, undefined);
      return jobs.run(2, input, 'all:false', [], async () =>
        ({ok: true, updated: 1, failed: 0, skipped: 0, results: [{ok: true, id: 'codex'}]}));
    }
    if (procedure === 'updates.status') {
      // Force the real direct peer to segment a response beyond the single encrypted frame size.
      if (input.refresh) {
        segmented = true;
        return {padding: '⛄'.repeat(2_450_000), jobs: jobs.list(1)};
      }
      if (segmented) {
        finish.resolve();
        await sleep(0);
      }
      return {jobs: jobs.list(1)};
    }
    if (procedure === 'updates.updateAllClis') {
      const result = await jobs.run(1, input, 'all:false', [], async progress => {
        batches++;
        const first = {id: 'codex', ok: true, newVersion: '2'};
        progress({targets: ['codex', 'claude'], results: [first]});
        await finish.promise;
        return {ok: false, updated: 1, failed: 1, results: [first, {id: 'claude', ok: false, error: 'Install failed'}]};
      });
      if (++starts === 1) server.revoke(phone.id); // disconnect after acceptance and before the reply
      return result;
    }
    if (procedure === 'code.terminalRead') {
      return {open: true, running: true, offset: 0, terminal, ackSeq: pty.ack(input.writerId)};
    }
    if (procedure === 'code.terminalWrite') {
      assert.equal(input.terminal, terminal);
      const result = await pty.send(input.data, input);
      if (!dropped) {
        dropped = true;
        server.revoke(phone.id);
      }
      return {...result, terminal};
    }
    assert.fail('Unexpected procedure ' + procedure);
  },
}, '127.0.0.1', 0);

try {
  const child = spawn(executable, [], {stdio: ['pipe', 'inherit', 'inherit'], timeout: 60_000});
  child.stdin.end(JSON.stringify({host: host.id, relay, device: phone.id, phoneKey: phone.privateKey.toString('base64'),
    publicKey: host.publicKey.toString('base64'), port: server.port}));
  const result = await new Promise((resolve, reject) => child.once('error', reject).once('exit', resolve));
  assert.equal(result, 0);
  assert.equal(starts, 2);
  assert.equal(batches, 1);
  assert.equal(segmented, true);
  assert.deepEqual(written, ['first', 'second']);
  console.log('Verified four sealed channels, one update batch and two distinct terminal writes.');
} finally {
  await server.close();
}
