import assert from 'node:assert/strict';

import {readFileSync} from 'node:fs';

import path from 'node:path';

import {after, test} from 'node:test';

import {REPO, startTestDaemon} from './helpers.mjs';

const TEST_EVIDENCE_KEY = Buffer.alloc(32, 7);

const {contextStores, useEvidenceKeySource} = await import('../src/context-awareness/stores.ts');

const server = await startTestDaemon();

after(() => server.close());

const {daemon} = server.running, bindings = await (await server.running.api()).bindings();

useEvidenceKeySource(daemon, () => TEST_EVIDENCE_KEY);

bindings.settings(0).set('contextAwareness', value => ({...value, enabled: true}));

const ledger = daemon.data.ledgerSqlite(0);

const rows = () => ledger.prepare('SELECT bundle_id, kind, source, url FROM context_awareness_events ORDER BY occurred_at').all().map(row => ({...row}));

test('every name contextWrite.mjs reads from its bindings is given', () => {
  const used = new Set([...readFileSync(path.join(REPO, 'vendor/aux-daemon/stores/contextWrite.mjs'), 'utf8').matchAll(/\bw\.([A-Za-z_$][\w$]*)/g)].map(match => match[1]));
  const source = readFileSync(new URL('../src/context-awareness/stores.ts', import.meta.url), 'utf8') + readFileSync(new URL('../src/bindings.ts', import.meta.url), 'utf8');
  assert.deepEqual([...used].filter(name => !new RegExp(`\\b${name}\\b`).test(source)).sort(), []);
});

test('a page capture and a native event are written', async () => {
  const {write} = contextStores(daemon, bindings), shouldCommit = () => true;
  await write.recordCapture({accountId: 0, targetId: 't1', url: 'https://example.com/', title: 'Example Domain', content: '- heading "Example Domain"', shape: 'aria', captureMs: 3, trigger: 'navigation'}, {shouldCommit});
  await write.recordContextAwarenessEvent(0, {source: 'mac_ax', kind: 'window.changed', occurredAt: Date.now(), appName: 'TextEdit', bundleId: 'com.apple.TextEdit', windowTitle: 'notes.txt', target: {}, payload: {kind: 'window.changed', reason: 'focus'}}, {shouldCommit});
  const written = rows();
  assert.ok(written.some(row => row.bundle_id === 'dev.aux.browser' && row.url === 'https://example.com/'), JSON.stringify(written));
  assert.ok(written.some(row => row.bundle_id === 'com.apple.TextEdit'), JSON.stringify(written));
});

test('the public store diagnostic verifies encrypted content and identifies a mismatched hash', async () => {
  const api = await server.running.api();
  const {create} = await import('../src/namespaces/context-awareness.ts');
  const router = api.core.router({contextAwareness: api.core.router(await create(api.core, daemon, bindings))});
  const caller = api.core.createCallerFactory(router)({honoCtx: undefined, clientKind: undefined, remoteAddress: undefined});
  const verify = () => caller.contextAwareness.verifyStore({accountId: 0, sample: 200, all: true});
  const clean = await verify();
  assert.ok(clean.checked > 0, 'the real captured blob was checked');
  assert.deepEqual(clean.mismatched, []);
  const {id} = ledger.prepare('SELECT id FROM context_awareness_blobs LIMIT 1').get();
  ledger.prepare('UPDATE context_awareness_blobs SET content_hash = ? WHERE id = ?').run('wrong-hash', id);
  assert.deepEqual((await verify()).mismatched, [id]);
});

