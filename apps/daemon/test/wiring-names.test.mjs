import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {after, test} from 'node:test';
import {argumentsOf, missingNames, recordFactories, recorded, resultsOf, sourceCode, storeReads, typeMembers, unresolved} from './wiring-names.mjs';
import {startTestDaemon} from './helpers.mjs';

recordFactories();
const server = await startTestDaemon();
after(() => server.close());
const {daemon} = server.running, bindings = await (await server.running.api()).bindings();
const [{createCore}, {NAMESPACES}, sync, {routineStore, routineSync}, {serviceRefreshes}, {chats, recentChats}] = await Promise.all([import('../src/trpc/core.ts'),
  import('../src/namespaces/index.ts'), import('../src/namespaces/sync.ts'), import('../src/namespaces/routines.ts'), import('../src/lifecycle/index.ts'), import('../src/namespaces/chat-stores.ts')]);
const core = createCore(daemon);
for (const load of Object.values(NAMESPACES)) {
  const namespace = await load();
  await namespace.create(core, daemon, namespace.NEEDS_BINDINGS ? bindings : undefined);
}
await Promise.all([sync.agentSync, sync.chatSync, sync.organizationSync, sync.syncProgress, sync.syncDrive].map(make => make(daemon, bindings)));
await serviceRefreshes(daemon, bindings);
// Organization sync's engines are made only for an account with sync on: the runtime again on its real deps, with account 0's
// scopes on, makes them (their start fails at once with no session); then off, which stops them.
{
  const {createOrganizationRuntime} = await import('../src/sync/organization.ts');
  const [deps] = argumentsOf('apps/daemon/src/sync/organization.ts#createOrganizationRuntime')[0];
  let on = true;
  const runtime = createOrganizationRuntime({...deps, identity: (accountId, scope) => ({...deps.identity(accountId, scope), userId: 'u-wiring', generation: 1, enabled: on})});
  runtime.reconcile(0);
  on = false;
  runtime.reconcile(0);
}

// Names a factory reads that its caller leaves out on purpose: where, and why the read is never reached there.
const UNREACHED = [
  {file: 'vendor/aux-daemon/namespaces/fullDiskAccess.mjs', names: ['f.prepareHelper', 'f.helperAppPath', 'f.contextAwarenessHelper'],
    why: 'request refuses at fixedOwner() before them: Messages access through the helper is parked (decision 20)'},
  {file: 'vendor/aux-daemon/stores/contextLedger.mjs', names: ['l.settings', 'l.helper', 'l.enqueueWindow'], via: /^(computer\/index|history\/search)\.ts$/,
    why: "read-only ledgers: they call listContextAwarenessRecents, hasRecentAttendedBrowsing and listHistorySummaries; Settings' helper and the summary queue are the namespace's"},
  {file: 'vendor/aux-daemon/bridge/binding.mjs', names: ['b.SessionStore'],
    why: 'only restoreCliBrowserBinding writes through it, which this daemon never calls: the engine restores a CLI chat\'s binding as it loads, with its own chat store (browser-control.md 5b; engine/server.ts)'},
];
const unreached = ({file, name, via}) => UNREACHED.some(entry => entry.file === file && entry.names.includes(name) && (!entry.via || via.some(step => entry.via.test(step))));

test('the sync, events and routines factories were all reached', () => {
  const seen = recorded();
  const expected = ['apps/daemon/src/sync/routines.ts#createRoutineSync', 'apps/daemon/src/sync/drive.ts#createDrive', 'apps/daemon/src/sync/agent-files.ts#createAgentFiles',
    'apps/daemon/src/sync/chats.ts#createChatSync', 'apps/daemon/src/sync/organization.ts#createOrganizationRuntime', 'apps/daemon/src/sync/progress.ts#createSyncProgress',
    'apps/daemon/src/sync/trigger.ts#createTrigger', 'apps/daemon/src/sync/share.ts#sessionSharing', 'apps/daemon/src/auth/cloud-account.ts#createCloudAccount',
    'apps/daemon/src/lifecycle/service-events.ts#serviceEventRefreshes', 'vendor/aux-daemon/stores/organizationSync.mjs#createOrganizationSync',
    'vendor/aux-daemon/stores/routines.mjs#create', 'vendor/aux-daemon/namespaces/sync.mjs#create', 'vendor/aux-daemon/limit-recovery.mjs#createLimitRecovery'];
  assert.deepEqual(expected.filter(name => !seen.has(name)), []);
  assert.ok(seen.size > 100, `${seen.size} factories`);
});

test('every name a factory reads is given', () => {
  assert.deepEqual(missingNames().filter(missing => !unreached(missing)).map(({file, factory, name, via}) => `${file} ${factory}: ${name} (from ${via.slice(0, 2).join(' < ')})`), []);
});

test('a service routine for another Mac is kept elsewhere, and forgotten once it is this Mac\'s', async () => {
  const routines = routineSync(daemon, bindings), here = randomUUID(), other = randomUUID(), at = new Date().toISOString();
  bindings.settings(0).set('routineDeviceId', () => here);
  const made = await routineStore(daemon, bindings).store.createRoutine(0, {name: 'Morning check', prompt: 'Check the news.', rrule: 'FREQ=DAILY'});
  const routine = {id: made.id, type: 'standalone', environment: 'device', deviceId: other, revision: made.revision + 1, appliedRevision: null, name: made.name, prompt: made.prompt,
    rrule: made.rrule, parentSessionId: null, channelId: null, projectId: null, status: 'active', nextRunAt: null, pausedAt: null, deletedAt: null, createdAt: at, updatedAt: at,
    metadata: {}, sessionConfig: made.sessionConfig ?? {}};
  const elsewhere = () => JSON.parse(readFileSync(path.join(daemon.data.paths.accountRoot(0), 'routines-elsewhere.json'), 'utf8')).routines;
  await routines.applyServerRoutine(0, routine);
  assert.deepEqual(Object.keys(elsewhere()), [made.id]);
  await routines.applyServerRoutine(0, {...routine, deviceId: here, revision: made.revision + 2});
  assert.deepEqual(elsewhere(), {});
  const row = id => bindings.stateDb(0).$client.prepare('SELECT status, revision FROM routines WHERE id = ?').get(id);
  assert.deepEqual({...row(made.id)}, {status: 'active', revision: made.revision + 2});
  // Deleted on the service: its runs are stopped through the store.
  await routines.applyServerRoutine(0, {...routine, deviceId: here, revision: made.revision + 3, status: 'deleted', deletedAt: at});
  assert.deepEqual({...row(made.id)}, {status: 'deleted', revision: made.revision + 3});
  // One this Mac never made is kept elsewhere while it is another Mac's, and is not made here when the service calls it this Mac's.
  const planted = {...routine, id: 'r-planted', revision: 1};
  await routines.applyServerRoutine(0, planted);
  assert.deepEqual(Object.keys(elsewhere()), ['r-planted']);
  await routines.applyServerRoutine(0, {...planted, deviceId: here, revision: 2});
  assert.deepEqual([elsewhere(), row('r-planted')], [{}, undefined]);
});

// The stores src reaches through a cast or a `Record<string, function>` type, where the typecheck can't see a missing
// method: the chat store (chat-stores.ts types it so), the routine record and store, and Aux's project, channel and memory
// files stores.
test('every method src reads on a store, or a cast says one has, is there', async () => {
  const first = factory => resultsOf(factory)[0];
  const chat = chats(daemon, bindings);
  const kinds = {
    chat: {made: /\bchats\(/, object: chat}, recentChats: {made: /\brecentChats\(/, object: recentChats(daemon, bindings)},
    // The lifecycle's chat store, as parts() hands it over.
    lifecycle: {made: /\bparts\(daemon, made\)/, object: {store: chat}, aliases: ['store']},
    routines: {made: /\broutineStore\(/, object: routineStore(daemon, bindings)}, routineStore: {made: /\bcreateRoutineStore\(/, object: first('vendor/aux-daemon/stores/routines.mjs#create')},
    projects: {made: /\bcreateProjectStore\(/, object: first('vendor/aux-daemon/stores/projects.mjs#create')},
    channels: {made: /\bcreateChannelStore\(/, object: first('vendor/aux-daemon/stores/channels.mjs#create')},
    memoryFiles: {made: /\bcreateMemoryFilesStore\(/, object: first('vendor/aux-daemon/stores/memoryFiles.mjs#create')},
  };
  for (const [kind, {object}] of Object.entries(kinds)) assert.ok(object, `no ${kind} store was made`);
  const files = await sourceCode(), types = typeMembers(files), missing = new Set();
  let read = 0;
  for (const {file, code} of files) {
    for (const {kind, alias, path: steps, cast} of storeReads(code, kinds, types(file))) {
      read++;
      const gap = unresolved(kinds[kind].object, steps);
      if (gap) missing.add(`${file}: ${kind} store${alias ? ` (${alias})` : ''}${cast ? ' cast' : ''} ${gap}`);
    }
  }
  assert.deepEqual([...missing], []);
  assert.ok(read > 100, `${read} reads`);
});
