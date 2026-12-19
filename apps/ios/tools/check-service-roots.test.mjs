// tools/check-service-roots.sh against made-up Aux checkouts and Swift sources, and against this repo's own Swift.
import {after, test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

const script = join(dirname(fileURLToPath(import.meta.url)), 'check-service-roots.sh');
const API = 'https://api.withaux.com', RELAY = 'https://relay.withaux.com', DEV = 'https://dev-cloud.withaux.com';
const ROOT = 'MIIHsjALBglghkgBZQMEAxIDggehAC', OTHER = 'MIIHsjALBglghkgBZQMEAxIDggehAD';
const made = [];
const scratch = () => { const dir = mkdtempSync(join(tmpdir(), 'service-roots-')); made.push(dir); return dir; };
after(() => made.forEach(dir => rmSync(dir, {recursive: true, force: true})));

const ts = records => `import type {TrustRecord} from './trust.ts';

export const SERVICE_TRUST: readonly TrustRecord[] = [
${records.map(([base, root, epoch]) => `  {base: '${base}', root: ${root ? `'${root}'` : 'null'}${epoch ? `, minimumEpoch: ${epoch}` : ''}},`).join('\n')}
];
`;
const swift = records => `    public static let build = RemoteServiceTrust([
${records.map(([base, root, epoch]) => `        try! Record(base: "${base}", root: ${root ? `"${root}"` : 'nil'}${epoch ? `, minimumEpoch: ${epoch}` : ''}),`).join('\n')}
    ])
`;

function check({aux, phone = aux, release = false, rawTs, rawSwift}) {
  const dir = scratch();
  mkdirSync(join(dir, 'aux/packages/service-channel'), {recursive: true});
  writeFileSync(join(dir, 'aux/packages/service-channel/roots.ts'), rawTs ?? ts(aux));
  writeFileSync(join(dir, 'RemoteServiceChannel.swift'), rawSwift ?? swift(phone));
  const run = spawnSync('/bin/bash', [script, ...(release ? ['--release'] : []), join(dir, 'aux'), join(dir, 'RemoteServiceChannel.swift')], {encoding: 'utf8'});
  return {status: run.status, out: run.stdout + run.stderr};
}

const unrooted = [[API], [RELAY], [DEV]], rooted = [[API, ROOT], [RELAY, ROOT], [DEV]];

test('the same records pass, and a release needs the production roots', () => {
  assert.equal(check({aux: unrooted}).status, 0);
  const plain = check({aux: unrooted, release: true});
  assert.equal(plain.status, 1);
  assert.match(plain.out, /api\.withaux\.com has no root/);
  assert.match(check({aux: [[API, ROOT], [RELAY], [DEV]], release: true}).out, /relay\.withaux\.com has no root/);
  assert.equal(check({aux: rooted, release: true}).status, 0);
});

test('any difference fails: a root, an order, an epoch, a missing address', () => {
  for (const phone of [[[API, OTHER], [RELAY, ROOT], [DEV]], [[RELAY, ROOT], [API, ROOT], [DEV]], [[API, ROOT, 2], [RELAY, ROOT], [DEV]],
    [[API, ROOT], [RELAY, ROOT]], [[API], [RELAY, ROOT], [DEV]]]) {
    const result = check({aux: rooted, phone});
    assert.equal(result.status, 1, JSON.stringify(phone));
    assert.match(result.out, /differs/);
  }
  // An explicit minimum epoch of 1 is the default.
  assert.equal(check({aux: [[API, ROOT, 1], [RELAY, ROOT], [DEV]], phone: rooted}).status, 0);
});

test('a record it cannot read fails instead of being skipped', () => {
  const computed = ts(rooted).replace(`root: '${ROOT}'}`, 'root: process.env.ROOT}');
  assert.match(check({aux: rooted, rawTs: computed}).out, /can't read this record/);
  assert.match(check({aux: rooted, rawSwift: 'let nothing = 0\n'}).out, /no record list/);
});

test("this repo's RemoteServiceTrust.build is a list the check reads", () => {
  // Against a roots.ts no build has, so it differs whatever the roots are: what matters is that it read every record.
  const dir = scratch();
  mkdirSync(join(dir, 'packages/service-channel'), {recursive: true});
  writeFileSync(join(dir, 'packages/service-channel/roots.ts'), ts([['https://example.invalid']]));
  const run = spawnSync('/bin/bash', [script, dir], {encoding: 'utf8'});
  assert.equal(run.status, 1);
  assert.match(run.stderr, /differs/);
  assert.match(run.stderr, /> https:\/\/api\.withaux\.com /);
});
