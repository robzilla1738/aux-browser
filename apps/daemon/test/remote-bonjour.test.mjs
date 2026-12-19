// The listener's Bonjour advertisement (direct-runtime.ts start): started through the daemon's launcher, since Aux's
// native policy refuses the daemon a direct spawn (it showed as "spawn EPERM" under Remote Control), and a failed
// advertisement never stops the listener or pairing.
import assert from 'node:assert/strict';
import {test} from 'node:test';

const {remoteCustody} = await import(new URL('../src/remote/custody.ts', import.meta.url).href);
const {createDirectRuntime} = await import(new URL('../src/remote/direct-runtime.ts', import.meta.url).href);

function runtime(t, launcher, logged = []) {
  const items = new Map();
  const custody = remoteCustody({read: key => items.get(key), save: (key, value) => items.set(key, value), clear: key => items.delete(key)});
  const made = createDirectRuntime({custody, name: 'Studio', pairingScope: () => 'scope', allowedAccount: () => true, call: async () => ({}),
    openLocal: () => { throw new Error('not used'); }, log: message => logged.push(message), launcher,
    listen: {address: '127.0.0.1', port: 0, addresses: () => [], advertise: true}});
  t.after(() => made.stop());
  return made;
}

test('the advertisement goes through the launcher and stops with the listener', async t => {
  const started = [], killed = [];
  let end;
  const made = runtime(t, (file, args) => {
    started.push([file, args[0], args[2]]);
    return {done: new Promise(resolve => { end = resolve; }), kill: signal => { killed.push(signal); end({exitCode: null, signal}); }};
  });
  await made.start();
  assert.deepEqual(started, [['/usr/bin/dns-sd', '-R', '_aux-link._tcp']]);
  assert.equal(made.listening, true);
  await made.stop();
  assert.deepEqual(killed, ['SIGTERM']);
});

test('a launcher that refuses leaves the listener up and says why in the log', async t => {
  const logged = [];
  const made = runtime(t, () => { throw Object.assign(new Error('spawn EPERM'), {code: 'EPERM'}); }, logged);
  await made.start();
  assert.equal(made.listening, true);
  assert.deepEqual(logged, ['[RemoteControl] Bonjour advertisement failed']);
});
