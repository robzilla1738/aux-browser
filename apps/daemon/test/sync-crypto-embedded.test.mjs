// The sync ciphers as the Node Aux's daemon embeds them (apps/daemon/native, Node 26.5 with OpenSSL 3.5.7), not the newer
// Node a developer or CI may run: build 718's first guest run found Drive names sealed with AES-256-GCM-SIV, which 26.5 does
// not have ("Unknown cipher"), so the Drive never synced there. Drive names are now the SIV construction from HMAC-SHA-256
// and AES-256-CTR.
import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import {test} from 'node:test';

const {OPAQUE_PATH, openDrivePath, sealDrivePath, withDriveCiphers} = await import(new URL('../src/sync/sync-crypto.ts', import.meta.url).href);

/** `crypto.getCiphers()` of official Node 26.5.0, for each name the daemon uses. Add a cipher only after checking it there. */
const EMBEDDED_NODE_CIPHERS = new Set(['aes-256-gcm', 'aes-256-ctr', 'aes-256-ecb', 'chacha20-poly1305']);

test('the daemon names only ciphers the embedded Node 26.5 has', () => {
  const root = new URL('../src/', import.meta.url);
  const used = new Set(readdirSync(root, {recursive: true}).filter(file => /\.(ts|mjs)$/.test(file) && !/\.test\./.test(file))
    .flatMap(file => [...readFileSync(new URL(file, root), 'utf8').matchAll(/'((?:aes-\d+|chacha20|camellia-\d+|aria-\d+|sm4|des-ede3?)(?:-[a-z0-9]+)*)'/g)].map(match => match[1])));
  assert.deepEqual([...used].filter(name => !EMBEDDED_NODE_CIPHERS.has(name)), []);
});

test('Drive names: the same path seals the same, opens back, and is bound to its account, generation and bytes', () => {
  const key = Buffer.alloc(32, 7), context = {userId: 'u1', generation: 2};
  const name = sealDrivePath(key, context, 'memory/MEMORY.md');
  assert.match(name, OPAQUE_PATH);
  assert.equal(sealDrivePath(key, context, 'memory/MEMORY.md'), name, 'deterministic');
  assert.notEqual(sealDrivePath(key, context, 'memory/MEMORY.mD'), name);
  assert.equal(openDrivePath(key, context, name), 'memory/MEMORY.md');
  assert.equal(openDrivePath(key, {...context, generation: 3}, name), undefined, 'another generation');
  assert.equal(openDrivePath(key, {...context, userId: 'u2'}, name), undefined, 'another account');
  assert.equal(openDrivePath(Buffer.alloc(32, 8), context, name), undefined, 'another key');
  const bytes = Buffer.from(name.slice(3), 'base64url');
  for (const at of [0, 15, 16, bytes.length - 1]) {
    const changed = Buffer.from(bytes);
    changed[at] ^= 1;
    assert.equal(openDrivePath(key, context, `p1.${changed.toString('base64url')}`), undefined, `byte ${at} changed`);
  }
  assert.equal(openDrivePath(key, context, 'memory/MEMORY.md'), undefined, 'a legacy plain path is not a name');
  withDriveCiphers(key, context, ciphers => assert.deepEqual([ciphers.sealPath('a.md'), ciphers.openPath(sealDrivePath(key, context, 'a.md'))], [sealDrivePath(key, context, 'a.md'), 'a.md']));
  assert.match(sealDrivePath(key, context, 'x'), OPAQUE_PATH, 'the shortest path still fits the service rule');
});
