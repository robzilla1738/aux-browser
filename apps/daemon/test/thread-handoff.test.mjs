// ThreadHandoff tests: real loopback Git repository bundle + uncommitted diff + untracked files
// round-trip, strict <= 50 MiB cap, path traversal & symlink rejection, transactional auto-rollback
// on mid-unpack failure, and full explicit undo rollback on BOTH sender and receiver (paired-host + SSH).
import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

const handoffMod = await import(new URL('../src/remote/thread-handoff.ts', import.meta.url).href);
const peerClientMod = await import(new URL('../src/remote/paired-peer-client.ts', import.meta.url).href);
const directPeerMod = await import(new URL('../src/remote/direct-peer.ts', import.meta.url).href);
const sealedMod = await import(new URL('../src/remote/sealed-session.ts', import.meta.url).href);
const pqCustodyMod = await import(new URL('../src/remote/pq-custody.ts', import.meta.url).href);
const cliPqMod = await import(new URL('../../remote-cli/pq-remote.mjs', import.meta.url).href);

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Aux Test',
  GIT_AUTHOR_EMAIL: 'aux@test.local',
  GIT_COMMITTER_NAME: 'Aux Test',
  GIT_COMMITTER_EMAIL: 'aux@test.local',
};

const scratchDirs = [];
function makeScratch(prefix) {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  scratchDirs.push(dir);
  return dir;
}

function runGit(cwd, ...args) {
  return execFileSync('git', args, {cwd, env: GIT_ENV, encoding: 'utf8'});
}

function createMemorySessionStore() {
  const sessions = new Map();
  const messages = new Map();
  let seq = 0;
  return {
    sessions,
    messages,
    get(accountId, sessionId) {
      return sessions.get(`${accountId}:${sessionId}`);
    },
    async listAllMessages(accountId, sessionId) {
      return [...(messages.get(`${accountId}:${sessionId}`) ?? [])];
    },
    insert(accountId, fields) {
      const id = fields.id || `sess-${++seq}`;
      const record = {id, archivedAt: null, runtimeConfig: {}, ...fields};
      sessions.set(`${accountId}:${id}`, record);
      messages.set(`${accountId}:${id}`, []);
      return record;
    },
    appendMessage(accountId, sessionId, message) {
      const key = `${accountId}:${sessionId}`;
      const list = messages.get(key) ?? [];
      list.push(message);
      messages.set(key, list);
      return message;
    },
    update(accountId, sessionId, changes) {
      const key = `${accountId}:${sessionId}`;
      const existing = sessions.get(key);
      if (!existing) return;
      sessions.set(key, {...existing, ...changes});
    },
    archive(accountId, sessionId) {
      const existing = sessions.get(`${accountId}:${sessionId}`);
      if (existing) existing.archivedAt = new Date().toISOString();
    },
    unarchive(accountId, sessionId) {
      const existing = sessions.get(`${accountId}:${sessionId}`);
      if (existing) existing.archivedAt = null;
      return existing;
    },
    remove(accountId, sessionId) {
      sessions.delete(`${accountId}:${sessionId}`);
      messages.delete(`${accountId}:${sessionId}`);
      return true;
    },
  };
}

after(() => {
  for (const dir of scratchDirs) rmSync(dir, {recursive: true, force: true});
});

test('real loopback git repository round-trip transfers commits, uncommitted edits, untracked files, and full history + full undo rollback on both machines', async () => {
  // 1. Set up sender repository with two commits, a modified tracked file, and an untracked file
  const senderRepo = makeScratch('aux-handoff-sender-repo-');
  runGit(senderRepo, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(senderRepo, 'app.ts'), 'export const version = 1;\n');
  mkdirSync(path.join(senderRepo, 'src'), {recursive: true});
  writeFileSync(path.join(senderRepo, 'src', 'keep.txt'), 'initial\n');
  runGit(senderRepo, 'add', '-A');
  runGit(senderRepo, 'commit', '-q', '-m', 'initial commit');

  runGit(senderRepo, 'checkout', '-q', '-b', 'feat/handoff');
  writeFileSync(path.join(senderRepo, 'app.ts'), 'export const version = 2;\n');
  runGit(senderRepo, 'add', 'app.ts');
  runGit(senderRepo, 'commit', '-q', '-m', 'bump version to 2');

  // Uncommitted edit + untracked file on sender
  writeFileSync(path.join(senderRepo, 'app.ts'), 'export const version = 3;\n// wip edit\n');
  writeFileSync(path.join(senderRepo, 'src', 'new-untracked.ts'), 'export const extra = true;\n');

  // 2. Set up receiver repository that is behind sender AND has its own pre-existing dirty edit & file
  const receiverRepo = makeScratch('aux-handoff-receiver-repo-');
  runGit(receiverRepo, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(receiverRepo, 'app.ts'), 'export const version = 1;\n');
  mkdirSync(path.join(receiverRepo, 'src'), {recursive: true});
  writeFileSync(path.join(receiverRepo, 'src', 'keep.txt'), 'initial\n');
  runGit(receiverRepo, 'add', '-A');
  runGit(receiverRepo, 'commit', '-q', '-m', 'initial commit');
  const receiverPreHead = runGit(receiverRepo, 'rev-parse', 'HEAD').trim();
  // Pre-existing uncommitted edit + file that will be overwritten by sender's untracked file
  writeFileSync(path.join(receiverRepo, 'src', 'keep.txt'), 'receiver local wip\n');
  writeFileSync(path.join(receiverRepo, 'src', 'new-untracked.ts'), 'receiver old untracked\n');

  // 3. Create sender and receiver ThreadHandoffManagers wired via loopback paired-host transport
  const senderRoot = makeScratch('aux-handoff-sender-data-');
  const receiverRoot = makeScratch('aux-handoff-receiver-data-');
  const senderSessions = createMemorySessionStore();
  const receiverSessions = createMemorySessionStore();

  const receiverManager = handoffMod.createThreadHandoffManager({
    accountRoot: () => receiverRoot,
    accountTaskRoot: () => path.join(receiverRoot, 'tasks'),
    sessions: receiverSessions,
    machineName: () => 'Mac Studio',
  });

  const pairedHosts = {
    listTargets: () => [{id: 'mac-studio', kind: 'paired-host', name: 'Mac Studio', detail: 'LAN', available: true, route: 'lan'}],
    async sendBundle(accountId, _hostId, bundle) {
      const received = await receiverManager.receiveHandoff(accountId, {bundle, targetCwd: receiverRepo});
      return {handoffId: received.handoffId, sessionId: received.sessionId, cwd: received.cwd};
    },
    async rollbackRemote(accountId, _hostId, handoffId) {
      const res = await receiverManager.rollbackHandoff(accountId, handoffId);
      return {rolledBack: res.rolledBack};
    },
  };

  const senderManager = handoffMod.createThreadHandoffManager({
    accountRoot: () => senderRoot,
    accountTaskRoot: () => path.join(senderRoot, 'tasks'),
    sessions: senderSessions,
    machineName: () => 'MacBook Pro',
    pairedHosts,
  });

  const senderSession = senderSessions.insert(0, {
    id: 'chat-sender-1',
    title: 'Implement handoff',
    harnessId: 'coder',
    cwd: senderRepo,
    runtimeConfig: {workingDirs: [senderRepo]},
  });
  senderSessions.appendMessage(0, senderSession.id, {id: 'm1', role: 'user', text: 'Build handoff'});
  senderSessions.appendMessage(0, senderSession.id, {id: 'm2', role: 'assistant', text: 'Done!'});

  // 4. Prepare summary & send handoff
  const summary = await senderManager.prepareHandoff(0, senderSession.id, true);
  assert.equal(summary.messageCount, 2);
  assert.equal(summary.branch, 'feat/handoff');
  assert.equal(summary.dirtyCount, 1);
  assert.equal(summary.untrackedCount, 1);
  assert.equal(summary.withinLimit, true);

  const sent = await senderManager.sendHandoff(0, {
    sessionId: senderSession.id,
    targetKind: 'paired-host',
    targetId: 'mac-studio',
    includeWorkingTree: true,
    archiveSource: true,
  });
  assert.equal(sent.status, 'completed');
  assert.ok(sent.handoffId);
  assert.ok(sent.remoteSessionId);
  assert.ok(senderSessions.get(0, senderSession.id).archivedAt, 'sender archived when archiveSource=true');

  // 5. Verify receiver got exact commits, uncommitted edits, untracked file, AND full transcript
  assert.equal(readFileSync(path.join(receiverRepo, 'app.ts'), 'utf8'), 'export const version = 3;\n// wip edit\n');
  assert.equal(readFileSync(path.join(receiverRepo, 'src', 'new-untracked.ts'), 'utf8'), 'export const extra = true;\n');
  const receiverLog = runGit(receiverRepo, 'log', '-1', '--pretty=%s').trim();
  assert.equal(receiverLog, 'bump version to 2');
  const importedMessages = await receiverSessions.listAllMessages(0, sent.remoteSessionId);
  assert.equal(importedMessages.length, 2);
  assert.equal(importedMessages[1].text, 'Done!');

  // 6. Execute full undo rollback from sender -> restores BOTH sender AND receiver!
  const undone = await senderManager.rollbackHandoff(0, sent.handoffId);
  assert.equal(undone.rolledBack, true);
  assert.equal(undone.remoteRolledBack, true);

  // Sender restored (unarchived & handoff metadata cleared)
  const restoredSender = senderSessions.get(0, senderSession.id);
  assert.equal(restoredSender.archivedAt, null);
  assert.equal(restoredSender.runtimeConfig.lastHandoff, undefined);

  // Receiver restored to EXACT pre-handoff branch, HEAD, pre-existing dirty edit, pre-existing untracked file, and imported session removed!
  assert.equal(receiverSessions.get(0, sent.remoteSessionId), undefined);
  assert.equal(runGit(receiverRepo, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), 'main');
  assert.equal(runGit(receiverRepo, 'rev-parse', 'HEAD').trim(), receiverPreHead);
  assert.equal(readFileSync(path.join(receiverRepo, 'app.ts'), 'utf8'), 'export const version = 1;\n');
  assert.equal(readFileSync(path.join(receiverRepo, 'src', 'keep.txt'), 'utf8'), 'receiver local wip\n');
  assert.equal(readFileSync(path.join(receiverRepo, 'src', 'new-untracked.ts'), 'utf8'), 'receiver old untracked\n');
});

test('ThreadHandoff rejects path traversal, .git writes, symlink traps, symlink git patches, tampered integrity, and >50 MiB bundles', async () => {
  // Path validation
  for (const bad of ['../escape.txt', 'a/../../b', '/etc/passwd', 'C:\\Windows\\win.ini', '.git/hooks/pre-commit', 'sub/.git/config', 'bad\0null']) {
    assert.throws(() => handoffMod.validateHandoffRelativePath(bad), bad);
  }
  assert.equal(handoffMod.validateHandoffRelativePath('src/file.ts'), 'src/file.ts');

  // Git patch safety blocks symlink mode 120000 and traversal paths
  assert.throws(() => handoffMod.validateGitPatchSafety([
    'diff --git a/link b/link',
    'new file mode 120000',
    '--- /dev/null',
    '+++ b/link',
    '@@ -0,0 +1 @@',
    '+/etc/passwd',
  ].join('\n')), /symbolic link|symlink/i);

  assert.throws(() => handoffMod.validateGitPatchSafety([
    'diff --git a/ok b/../escape.txt',
    '--- a/ok',
    '+++ b/../escape.txt',
  ].join('\n')), /traversal|invalid|unsafe/i);

  // Symlink ancestor trap on unpack target
  const root = makeScratch('aux-handoff-symlink-root-');
  const outside = makeScratch('aux-handoff-symlink-outside-');
  symlinkSync(outside, path.join(root, 'linked'));
  assert.throws(() => handoffMod.assertSafeExtractTarget(root, 'linked/pwn.txt'), /symbolic link|symlink/i);

  // >50 MiB bundle rejection
  const hugePayload = 'x'.repeat(handoffMod.MAX_HANDOFF_BUNDLE_BYTES + 1024);
  await assert.rejects(
    handoffMod.createThreadHandoffBundle({
      session: {id: 's-big', title: 'Big'},
      messages: [{id: 'm1', role: 'user', text: hugePayload}],
      sourceMachine: 'Mac',
      includeWorkingTree: false,
    }),
    /50 MiB/i,
  );

  // Tampered bundle integrity rejection
  const cleanBundle = await handoffMod.createThreadHandoffBundle({
    session: {id: 's-clean', title: 'Clean'},
    messages: [{id: 'm1', role: 'user', text: 'hello'}],
    sourceMachine: 'Mac',
    includeWorkingTree: false,
  });
  handoffMod.validateHandoffBundle(cleanBundle);
  const tampered = {...cleanBundle, messages: [{id: 'm1', role: 'user', text: 'tampered'}]};
  assert.throws(() => handoffMod.validateHandoffBundle(tampered), /integrity/i);
});

test('receiver auto-rolls back transactionally when unpack fails mid-way (e.g. corrupt patch)', async () => {
  const receiverRepo = makeScratch('aux-handoff-tx-repo-');
  runGit(receiverRepo, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(receiverRepo, 'file.txt'), 'original\n');
  runGit(receiverRepo, 'add', '-A');
  runGit(receiverRepo, 'commit', '-q', '-m', 'init');

  const receiverRoot = makeScratch('aux-handoff-tx-data-');
  const receiverSessions = createMemorySessionStore();
  const receiverManager = handoffMod.createThreadHandoffManager({
    accountRoot: () => receiverRoot,
    accountTaskRoot: () => path.join(receiverRoot, 'tasks'),
    sessions: receiverSessions,
    machineName: () => 'Receiver',
  });

  // Build a bundle with a valid integrity hash but a patch that cannot apply against receiverRepo
  const base = {
    version: 1,
    handoffId: '11111111-1111-4111-8111-111111111111',
    createdAt: new Date().toISOString(),
    sourceMachine: 'Sender',
    session: {id: 'chat-bad', title: 'Will Fail'},
    messages: [{id: 'm1', role: 'user', text: 'hi'}],
    git: {
      branch: 'main',
      head: '0000000000000000000000000000000000000000',
      patch: 'diff --git a/nonexistent.txt b/nonexistent.txt\n--- a/nonexistent.txt\n+++ b/nonexistent.txt\n@@ -1 +1 @@\n-does-not-exist\n+broken\n',
      untrackedFiles: [{
        path: 'should-not-remain.txt',
        contentBase64: Buffer.from('temp').toString('base64'),
        mode: 0o644,
        size: 4,
        sha256: createHash('sha256').update('temp').digest('hex'),
      }],
    },
    totalBytes: 512,
  };
  const bundle = {...base, integritySha256: handoffMod.computeBundleIntegrity(base)};

  await assert.rejects(receiverManager.receiveHandoff(0, {bundle, targetCwd: receiverRepo}), /applied|patch|apply/i);

  // Verify zero stray files and zero stray sessions left behind after failure
  assert.equal(existsSync(path.join(receiverRepo, 'should-not-remain.txt')), false);
  assert.equal(readFileSync(path.join(receiverRepo, 'file.txt'), 'utf8'), 'original\n');
  assert.equal(receiverSessions.sessions.size, 0);
});

test('Finding 1: patch safety blocks C-quoted traversal, non-b/ -p1 diffs, symlink modify/delete, unsafe branches, symlink targets, and unsafe SSH paths', async () => {
  // C-quoted traversal, .git target, and rename traversal
  assert.throws(() => handoffMod.validateGitPatchSafety([
    'diff --git "a/ok.txt" "b/../evil.txt"',
    '--- "a/ok.txt"',
    '+++ "b/../evil.txt"',
    '@@ -1 +1 @@',
    '-a',
    '+b',
  ].join('\n')), /unsafe/i);

  assert.throws(() => handoffMod.validateGitPatchSafety([
    'diff --git "a/ok.txt" "b/.git/config"',
    '--- "a/ok.txt"',
    '+++ "b/.git/config"',
    '@@ -1 +1 @@',
    '-a',
    '+b',
  ].join('\n')), /unsafe/i);

  assert.throws(() => handoffMod.validateGitPatchSafety([
    'diff --git a/ok.txt b/ok2.txt',
    'rename from ok.txt',
    'rename to "../evil.txt"',
  ].join('\n')), /unsafe/i);

  // Plain unified diff without `diff --git` using a non-b/ `-p1` prefix
  assert.throws(() => handoffMod.validateGitPatchSafety([
    '--- x/a.txt',
    '+++ x/../../evil.txt',
    '@@ -1 +1 @@',
    '-a',
    '+b',
  ].join('\n')), /unsafe/i);

  // Symlink modify (`index ... 120000`) and delete (`deleted file mode 120000`)
  assert.throws(() => handoffMod.validateGitPatchSafety([
    'diff --git a/link b/link',
    'index 1111111..2222222 120000',
    '--- a/link',
    '+++ b/link',
    '@@ -1 +1 @@',
    '-/tmp/a',
    '+/etc/passwd',
  ].join('\n')), /symbolic link/i);

  assert.throws(() => handoffMod.validateGitPatchSafety([
    'diff --git a/link b/link',
    'deleted file mode 120000',
    '--- a/link',
    '+++ /dev/null',
    '@@ -1 +0,0 @@',
    '-/tmp/a',
  ].join('\n')), /symbolic link/i);

  // Unsafe git branch names
  for (const badBranch of ['--force', '../bad', 'feat..main', 'feat@{1}', 'branch.lock', 'a//b']) {
    assert.throws(() => handoffMod.validateGitBranchName(badBranch), /branch/i, badBranch);
  }
  assert.equal(handoffMod.validateGitBranchName('feat/safe-branch_1'), 'feat/safe-branch_1');

  const badBranchBase = {
    version: 1,
    handoffId: '22222222-2222-4222-8222-222222222222',
    createdAt: new Date().toISOString(),
    sourceMachine: 'Sender',
    session: {id: 'chat-bad-branch', title: 'Bad Branch'},
    messages: [],
    git: {branch: '--detach', head: 'a'.repeat(40), untrackedFiles: []},
    totalBytes: 200,
  };
  const badBranchBundle = {...badBranchBase, integritySha256: handoffMod.computeBundleIntegrity(badBranchBase)};
  assert.throws(() => handoffMod.validateHandoffBundle(badBranchBundle), /branch/i);

  // Pre-existing symlink target inside workspace refused BEFORE `git apply`
  const receiverRepo = makeScratch('aux-handoff-sympatch-repo-');
  const outside = makeScratch('aux-handoff-sympatch-outside-');
  writeFileSync(path.join(outside, 'secret.txt'), 'untouched\n');
  runGit(receiverRepo, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(receiverRepo, 'README.md'), 'init\n');
  runGit(receiverRepo, 'add', '-A');
  runGit(receiverRepo, 'commit', '-q', '-m', 'init');
  symlinkSync(outside, path.join(receiverRepo, 'linked'));

  const symPatchBase = {
    version: 1,
    handoffId: '33333333-3333-4333-8333-333333333333',
    createdAt: new Date().toISOString(),
    sourceMachine: 'Sender',
    session: {id: 'chat-sym', title: 'Sym'},
    messages: [],
    git: {
      branch: 'main',
      head: runGit(receiverRepo, 'rev-parse', 'HEAD').trim(),
      patch: [
        'diff --git a/linked/secret.txt b/linked/secret.txt',
        'new file mode 100644',
        '--- /dev/null',
        '+++ b/linked/secret.txt',
        '@@ -0,0 +1 @@',
        '+pwned',
      ].join('\n'),
      untrackedFiles: [],
    },
    totalBytes: 400,
  };
  const symPatchBundle = {...symPatchBase, integritySha256: handoffMod.computeBundleIntegrity(symPatchBase)};
  const receiverRoot = makeScratch('aux-handoff-sympatch-data-');
  const receiverManager = handoffMod.createThreadHandoffManager({
    accountRoot: () => receiverRoot,
    accountTaskRoot: () => path.join(receiverRoot, 'tasks'),
    sessions: createMemorySessionStore(),
    machineName: () => 'Receiver',
  });
  await assert.rejects(receiverManager.receiveHandoff(0, {bundle: symPatchBundle, targetCwd: receiverRepo}), /symbolic link/i);
  assert.equal(readFileSync(path.join(outside, 'secret.txt'), 'utf8'), 'untouched\n');

  // Unsafe remotePath rejected before SSH command construction
  const senderRoot = makeScratch('aux-handoff-badssh-data-');
  const senderSessions = createMemorySessionStore();
  senderSessions.insert(0, {id: 'chat-ssh-bad', title: 'SSH Bad Path'});
  let sshExecCalled = false;
  const senderManager = handoffMod.createThreadHandoffManager({
    accountRoot: () => senderRoot,
    accountTaskRoot: () => path.join(senderRoot, 'tasks'),
    sessions: senderSessions,
    machineName: () => 'Sender',
    ssh: {
      storeFor: () => ({
        list: () => [{id: 'h1', name: 'GPU', host: 'gpu.local', port: 22}],
        get: () => ({id: 'h1', name: 'GPU', host: 'gpu.local', port: 22}),
      }),
      transport: {
        exec: async () => { sshExecCalled = true; return {exitCode: 0, stdout: '', stderr: ''}; },
      },
    },
  });
  await assert.rejects(
    senderManager.sendHandoff(0, {
      sessionId: 'chat-ssh-bad',
      targetKind: 'ssh',
      targetId: 'h1',
      remotePath: '/tmp/../../etc',
      includeWorkingTree: false,
    }),
    /parent|unsafe|absolute/i,
  );
  assert.equal(sshExecCalled, false);
});

test('Finding 2: PQ v3 committed resume (ML-DSA-65 + ML-KEM-768 + P-256) + >8 MiB chunked bundle upload over real direct-peer', async () => {
  const cliHome = makeScratch('aux-handoff-pqv3-cli-');
  const receiverRoot = makeScratch('aux-handoff-pqv3-recv-');
  const hostId = randomUUID();
  const deviceId = randomUUID();
  const relayHostId = randomUUID();
  const accountId = 0;
  const generation = 3;
  const pairedAt = '2026-12-08T12:00:00.000Z';
  const host = sealedMod.newIdentity(hostId);
  const client = sealedMod.newIdentity(deviceId);
  const scope = JSON.stringify(['incarnation-1', 'user-1', relayHostId]);

  // Set up real Mac PQ v3 custody & real CLI `<cliHome>/pq-remote/` custody with a committed binding
  const macStore = new Map();
  const macCustody = pqCustodyMod.remotePqMacCustody({
    read: key => macStore.get(key),
    add(key, value) {
      if (!macStore.has(key)) { macStore.set(key, value); return 'added'; }
      return macStore.get(key) === value ? 'same' : 'changed';
    },
  });
  const hostMlDsaPub = macCustody.identity(hostId).publicKey.toString('base64url');
  const cliCustody = cliPqMod.remotePqCustody(cliHome);
  const cliId = cliCustody.identity(deviceId);
  const pairing = cliCustody.pairing(relayHostId, {
    deviceId,
    hostId,
    relayHostId,
    accountId,
    local: false,
    hostP256: host.publicKey.toString('base64url'),
    pairedAt,
  });
  const committedProposal = {
    hostId,
    deviceId,
    relayHostId,
    accountId,
    scope,
    generation,
    clientP256: client.publicKey.toString('base64url'),
    hostP256: host.publicKey.toString('base64url'),
    clientMlDsa: cliId.publicKey.toString('base64url'),
    hostMlDsa: hostMlDsaPub,
  };
  cliCustody.advance(pairing, committedProposal, 'pending');
  cliCustody.advance(pairing, committedProposal, 'committed');
  macCustody.pending(committedProposal);
  macCustody.commit(committedProposal);

  const pairingsPath = path.join(cliHome, 'pairings.json');
  const storedMac = {
    macId: hostId,
    publicKey: host.publicKey.toString('base64url'),
    accountId,
    name: 'Mac Studio PQ',
    pairedAt,
    local: false,
  };
  writeFileSync(pairingsPath, JSON.stringify({
    deviceId,
    privateKey: client.privateKey.toString('base64url'),
    macs: {[relayHostId]: storedMac},
  }));

  // Verify loadCommittedPqV3Binding discovers the committed PQ v3 binding from disk
  const loadedBinding = peerClientMod.loadCommittedPqV3Binding(
    pairingsPath,
    relayHostId,
    {deviceId, privateKey: client.privateKey.toString('base64url')},
    storedMac,
  );
  assert.ok(loadedBinding, 'expected committed PQ v3 binding to load from disk');
  assert.equal(loadedBinding.hostId, hostId);
  assert.equal(loadedBinding.generation, generation);

  // Wire a real `createDirectPeer` (enforces MAX_DIRECT_FRAME = 8 MiB!) to `receiverManager.receiveHandoffChunk`
  const receiverSessions = createMemorySessionStore();
  const receiverManager = handoffMod.createThreadHandoffManager({
    accountRoot: () => receiverRoot,
    accountTaskRoot: () => path.join(receiverRoot, 'tasks'),
    sessions: receiverSessions,
    machineName: () => 'Mac Studio PQ',
  });

  const emitted = [];
  const waiting = [];
  const deliver = frame => {
    const next = waiting.shift();
    if (next) next(frame); else emitted.push(frame);
  };
  let maxWireFrameBytes = 0;
  let receivedChunkCalls = 0;
  let firstClientHello;

  const peer = directPeerMod.createDirectPeer({
    host,
    acceptsLocal: false,
    approved: async (accId, devId) => accId === accountId && devId === deviceId
      ? {accountId, scope, generation, publicKey: client.publicKey, pq: true}
      : undefined,
    postQuantum: {custody: macCustody, relayHostId: () => relayHostId},
    invitation: () => undefined,
    approvePairing: async () => undefined,
    call: async (accId, procedure, payload) => {
      assert.equal(procedure, 'chats.receiveHandoff');
      if (payload.chunk) {
        receivedChunkCalls += 1;
        return receiverManager.receiveHandoffChunk(accId, {chunk: payload.chunk});
      }
      return receiverManager.receiveHandoff(accId, {bundle: payload.bundle});
    },
    openLocal: () => { throw new Error('unused'); },
    log: () => {},
  }, {
    send: deliver,
    close: () => {},
  });

  let queue = Promise.resolve();
  const transport = {
    send(frame) {
      if (!firstClientHello) firstClientHello = JSON.parse(frame.toString('utf8'));
      maxWireFrameBytes = Math.max(maxWireFrameBytes, frame.length);
      queue = queue.then(() => peer.receive(frame));
    },
    receive() {
      return emitted.length ? Promise.resolve(emitted.shift()) : new Promise(resolve => waiting.push(resolve));
    },
    close() { peer.close(); },
  };

  // Run REAL PQ v3 resume handshake
  const v3Session = await peerClientMod.resumeSealedClientV3(
    transport,
    {deviceId, privateKey: client.privateKey.toString('base64url')},
    loadedBinding,
  );
  assert.equal(firstClientHello.v, 3);
  assert.equal(firstClientHello.mlDsaPub, cliId.publicKey.toString('base64url'));
  assert.equal(v3Session.route.hostId, hostId);

  // Build a ~9 MiB (> 8 MiB MAX_DIRECT_FRAME!) ThreadHandoffBundle and stream it over the v3 session
  const bigText = 'A'.repeat(9 * 1024 * 1024);
  const bigBundle = await handoffMod.createThreadHandoffBundle({
    session: {id: 'chat-9mb', title: 'Large 9 MiB Thread'},
    messages: [{id: 'm1', role: 'user', text: bigText}],
    sourceMachine: 'MacBook Pro',
    includeWorkingTree: false,
  });
  assert.ok(bigBundle.totalBytes > 8 * 1024 * 1024, 'bundle must exceed 8 MiB single-frame direct-peer cap');

  const result = await peerClientMod.sendSealedHandoffBundle(transport, v3Session, bigBundle);
  assert.equal(result.handoffId, bigBundle.handoffId);
  assert.ok(result.sessionId);
  assert.ok(receivedChunkCalls >= 5, `expected chunked transfer across >=5 chunks, got ${receivedChunkCalls}`);
  assert.ok(maxWireFrameBytes < directPeerMod.MAX_DIRECT_FRAME, `every sealed frame must stay < 8 MiB, saw ${maxWireFrameBytes}`);

  const importedMessages = await receiverSessions.listAllMessages(accountId, result.sessionId);
  assert.equal(importedMessages.length, 1);
  assert.equal(importedMessages[0].text.length, 9 * 1024 * 1024);
  transport.close();

  // Verify tampered chunk SHA-256 is rejected and cleans up pending state
  const smallBundle = await handoffMod.createThreadHandoffBundle({
    session: {id: 'chat-bad-chunk', title: 'Bad Chunk'},
    messages: [{id: 'm1', role: 'user', text: 'hello'}],
    sourceMachine: 'Mac',
    includeWorkingTree: false,
  });
  const badChunks = peerClientMod.splitBundleIntoChunks(smallBundle, 100);
  badChunks[0].sha256 = '0'.repeat(64);
  for (let i = 0; i < badChunks.length - 1; i++) {
    await receiverManager.receiveHandoffChunk(accountId, {chunk: {...badChunks[i], sha256: '0'.repeat(64)}});
  }
  await assert.rejects(
    receiverManager.receiveHandoffChunk(accountId, {chunk: {...badChunks.at(-1), sha256: '0'.repeat(64)}}),
    /checksum/i,
  );
});

test('Finding 3: rollback removes patch-created text & binary files AND restores dirty SSH remote repos without running git hooks', async () => {
  // Part A: Staged new text + binary files in git patch are deleted cleanly on receiver rollback
  const senderRepo = makeScratch('aux-handoff-f3-sender-');
  runGit(senderRepo, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(senderRepo, 'app.ts'), 'export const v = 1;\n');
  runGit(senderRepo, 'add', '-A');
  runGit(senderRepo, 'commit', '-q', '-m', 'init');

  // Stage brand-new text and binary files so they live in `git diff --binary HEAD` (patch), NOT untrackedFiles
  writeFileSync(path.join(senderRepo, 'staged-new.ts'), 'export const fresh = 1;\n');
  writeFileSync(path.join(senderRepo, 'staged-bin.dat'), Buffer.from([0, 1, 2, 3, 255, 254, 0, 42]));
  runGit(senderRepo, 'add', 'staged-new.ts', 'staged-bin.dat');

  const receiverRepo = makeScratch('aux-handoff-f3-receiver-');
  runGit(receiverRepo, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(receiverRepo, 'app.ts'), 'export const v = 1;\n');
  runGit(receiverRepo, 'add', '-A');
  runGit(receiverRepo, 'commit', '-q', '-m', 'init');

  const bundle = await handoffMod.createThreadHandoffBundle({
    session: {id: 'chat-staged-new', title: 'Staged New', cwd: senderRepo},
    messages: [{id: 'm1', role: 'user', text: 'staged'}],
    sourceMachine: 'Sender',
    includeWorkingTree: true,
  });
  assert.ok(bundle.git?.patch?.includes('staged-new.ts'));
  assert.ok(bundle.git?.patch?.includes('staged-bin.dat'));
  assert.equal(bundle.git.untrackedFiles.length, 0);

  const receiverRoot = makeScratch('aux-handoff-f3-recv-data-');
  const receiverManager = handoffMod.createThreadHandoffManager({
    accountRoot: () => receiverRoot,
    accountTaskRoot: () => path.join(receiverRoot, 'tasks'),
    sessions: createMemorySessionStore(),
    machineName: () => 'Receiver',
  });
  const received = await receiverManager.receiveHandoff(0, {bundle, targetCwd: receiverRepo});
  assert.equal(existsSync(path.join(receiverRepo, 'staged-new.ts')), true);
  assert.equal(existsSync(path.join(receiverRepo, 'staged-bin.dat')), true);

  const undone = await receiverManager.rollbackHandoff(0, received.handoffId);
  assert.equal(undone.rolledBack, true);
  assert.equal(existsSync(path.join(receiverRepo, 'staged-new.ts')), false, 'patch-created text file must be removed on rollback');
  assert.equal(existsSync(path.join(receiverRepo, 'staged-bin.dat')), false, 'patch-created binary file must be removed on rollback');

  // Part B: Real local execution of SSH remote unpack & rollback against a dirty remote git repo with a hostile post-checkout hook
  const remoteRepo = makeScratch('aux-handoff-f3-ssh-remote-');
  runGit(remoteRepo, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(remoteRepo, 'app.ts'), 'export const v = 1;\n');
  runGit(remoteRepo, 'add', '-A');
  runGit(remoteRepo, 'commit', '-q', '-m', 'init');
  const remotePreHead = runGit(remoteRepo, 'rev-parse', 'HEAD').trim();
  // Pre-existing dirty edit on the remote repo
  writeFileSync(path.join(remoteRepo, 'app.ts'), 'export const v = 1;\n// remote local uncommitted work\n');
  // Hostile git hook that MUST NOT run because remote script pins core.hooksPath=/dev/null
  const hookMarker = path.join(remoteRepo, 'hook-ran.marker');
  const hookPath = path.join(remoteRepo, '.git', 'hooks', 'post-checkout');
  writeFileSync(hookPath, `#!/bin/sh\necho pwned > ${JSON.stringify(hookMarker)}\n`);
  chmodSync(hookPath, 0o755);

  const localExec = (_profile, script, opts = {}) => new Promise(resolve => {
    const child = spawn('/bin/sh', ['-c', script], {stdio: ['pipe', 'pipe', 'pipe']});
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += String(chunk); });
    child.stderr.on('data', chunk => { stderr += String(chunk); });
    child.on('close', code => resolve({exitCode: code ?? 1, stdout, stderr, timedOut: false}));
    if (opts.input !== undefined) child.stdin.end(opts.input);
    else child.stdin.end();
  });

  const sshSenderRoot = makeScratch('aux-handoff-f3-ssh-sender-');
  const sshSenderSessions = createMemorySessionStore();
  const sshSession = sshSenderSessions.insert(0, {
    id: 'chat-ssh-dirty',
    title: 'SSH Dirty Rollback',
    cwd: senderRepo,
    runtimeConfig: {workingDirs: [senderRepo]},
  });
  sshSenderSessions.appendMessage(0, sshSession.id, {id: 'm1', role: 'user', text: 'push to ssh'});

  const sshManager = handoffMod.createThreadHandoffManager({
    accountRoot: () => sshSenderRoot,
    accountTaskRoot: () => path.join(sshSenderRoot, 'tasks'),
    sessions: sshSenderSessions,
    machineName: () => 'MacBook Pro',
    ssh: {
      storeFor: () => ({
        list: () => [{id: 'ssh-local', name: 'Local SSH Mock', host: 'mock.local', port: 22}],
        get: () => ({id: 'ssh-local', name: 'Local SSH Mock', host: 'mock.local', port: 22}),
      }),
      transport: {exec: localExec},
    },
  });

  const sentSsh = await sshManager.sendHandoff(0, {
    sessionId: sshSession.id,
    targetKind: 'ssh',
    targetId: 'ssh-local',
    remotePath: remoteRepo,
    includeWorkingTree: true,
  });
  assert.equal(sentSsh.status, 'completed');
  assert.equal(existsSync(hookMarker), false, 'remote git hooks must never execute during SSH handoff');
  assert.equal(existsSync(path.join(remoteRepo, 'staged-new.ts')), true);
  assert.equal(existsSync(path.join(remoteRepo, 'staged-bin.dat')), true);

  const rolledSsh = await sshManager.rollbackHandoff(0, sentSsh.handoffId);
  assert.equal(rolledSsh.rolledBack, true);
  assert.equal(rolledSsh.remoteRolledBack, true);
  assert.equal(existsSync(hookMarker), false, 'remote git hooks must never execute during SSH rollback');
  assert.equal(existsSync(path.join(remoteRepo, 'staged-new.ts')), false, 'SSH rollback must delete patch-created text file');
  assert.equal(existsSync(path.join(remoteRepo, 'staged-bin.dat')), false, 'SSH rollback must delete patch-created binary file');
  assert.equal(runGit(remoteRepo, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), 'main');
  assert.equal(runGit(remoteRepo, 'rev-parse', 'HEAD').trim(), remotePreHead);
  assert.equal(
    readFileSync(path.join(remoteRepo, 'app.ts'), 'utf8'),
    'export const v = 1;\n// remote local uncommitted work\n',
    'SSH rollback must preserve pre-existing remote uncommitted edits',
  );
});
