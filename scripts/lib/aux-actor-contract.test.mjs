// Keeps the AuxActor v1 contract in step between the daemon's fixture of it (vendor/aux-daemon/computer/test-protocol.json,
// which the daemon's computer harness reads), the native protocol (AuxActor.pdl) and what the native bridge can actually
// answer or emit (its C++ sources in chromium/tree).
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {chromiumTreeSource} from './chromium-tree-source.mjs';

const contract = JSON.parse(readFileSync(new URL('../../vendor/aux-daemon/computer/test-protocol.json', import.meta.url), 'utf8'));
const native = path => chromiumTreeSource(path).toString('utf8');
const pdl = native('third_party/blink/public/devtools_protocol/domains/AuxActor.pdl');
const handler = native('chrome/browser/aux/actor/aux_actor_handler.cc');
const results = native('chrome/browser/aux/actor/result_codes.cc');

const live = map => Object.keys(map).filter(key => map[key] === 'live');
const sorted = values => [...new Set(values)].sort();
const pdlNames = kind => sorted([...pdl.matchAll(new RegExp(`^  ${kind} (\\w+)$`, 'gm'))].map(match => match[1]));
// The Strings({...}) list getVersion returns for `out`.
const version = out => {
  const match = handler.match(new RegExp(`\\*${out} = Strings\\(\\{([^}]*)\\}\\)`));
  assert.ok(match, out);
  return sorted([...match[1].matchAll(/"([^"]+)"/g)].map(m => m[1]));
};

test('the PDL declares exactly the contract methods and only contract events', () => {
  assert.deepEqual(pdlNames('command'), sorted(Object.keys(contract.methods)));
  const events = pdlNames('event');
  for (const event of events) assert.ok(event in contract.events, `${event} is not in the contract`);
  for (const event of live(contract.events)) assert.ok(events.includes(event), `live ${event} missing from the PDL`);
});

test('getVersion reports the contract and what it marks live', () => {
  assert.equal(handler.match(/kContract\[\] = "([^"]+)"/)[1], contract.contract);
  for (const name of live(contract.methods)) assert.ok(version('out_methods').includes(name), `method ${name}`);
  for (const name of contract.capabilities) assert.ok(version('out_methods').includes(name), `capability ${name}`);
  assert.deepEqual(version('out_kinds'), sorted(live(contract.kinds)));
  assert.deepEqual(version('out_actions'), sorted(live(contract.actions)));
  assert.deepEqual(version('out_wait_until'), sorted(live(contract.enums.waitUntil)));
  assert.deepEqual(version('out_events'), sorted(live(contract.events)));
});

test('every pending method answers unsupported', () => {
  for (const method of Object.keys(contract.methods).filter(name => contract.methods[name] === 'pending')) {
    assert.match(handler, new RegExp(`Error\\("unsupported", "${method}"\\)`), method);
  }
});

test('every action code the bridge emits is one the contract knows', () => {
  const known = new Set(Object.keys(contract.actionErrors));
  const codes = sorted([
    ...[...results.matchAll(/\{"([a-z-]+)", (?:true|false)\}/g)].map(m => m[1]),
    ...[...results.matchAll(/ActionOutcome\{"([a-z-]+)"/g)].map(m => m[1]),
  ]);
  assert.ok(codes.length, 'the result table was read');
  for (const code of codes) assert.ok(known.has(code), `action code ${code}`);
});
