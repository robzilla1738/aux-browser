import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {projectFile} from './namespaces/code-scripts.mjs';
import {applyWorktreeLayout} from './namespaces/code-worktrees.mjs';
import {inspectCodeWorkspace, stripJsonc} from './namespaces/code-workspace.mjs';
import {create as createCode} from './namespaces/code.mjs';
import {startTestDaemon} from '../../apps/daemon/test/helpers.mjs';

const git = (cwd, ...args) => execFileSync('git', args, {cwd, encoding: 'utf8', env: {...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 't@example.com'}});

function initRepo(dir) {
  git(dir, 'init', '-b', 'main');
  writeFileSync(path.join(dir, 'README.md'), '# Repo\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'Initial commit');
}

function makeCodeHarness(root, chatsMap) {
  const emitted = [];
  const services = {
    SessionStore: {
      get: (_a, id) => chatsMap.get(id),
      update: (_a, id, patch) => {
        const prev = chatsMap.get(id);
        if (prev) chatsMap.set(id, {...prev, ...patch});
        return chatsMap.get(id);
      },
      listFull: () => [...chatsMap.values()],
    },
    ProjectStore: {get: () => undefined, list: () => []},
    GlobalAgentSessionServer: {
      isRunning: () => false,
      getLoadedAgent: () => null,
      reloadLoadedAgentSession: async () => {},
    },
    EventBus: {on: () => {}, emit: (e, d) => { emitted.push({e, d}); return Promise.resolve(); }},
    settings: () => ({get: () => undefined, setAsync: async () => {}}),
    mergePermissionConfig: (_a, b) => b,
    permissionForMode: () => ({}),
    getSessionTaskDir: chat => path.join(path.dirname(root), 'task', 'sessions', chat.id),
    getAccountRoot: () => path.join(path.dirname(root), 'task'),
  };
  const chain = (schemas = []) => ({
    input(schema) { return chain([...schemas, schema]); },
    use() { return chain(schemas); },
    query(fn) { return {kind: 'query', fn}; },
    mutation(fn) { return {kind: 'mutation', fn}; },
  });
  const router = createCode({accountProcedure: chain(), code: services, logger: {warn() {}, info() {}}});
  const call = (name, input = {}) => router[name].fn({ctx: {accountId: 1}, input: {sessionId: 'chat-1', ...input}});
  return {router, call, emitted};
}

test('aux.json parses worktreeLayout, runOnCreate, runOnSettle, stopOnSettle, and worktreeCleanup', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'aux-json-parse-'));
  try {
    writeFileSync(path.join(dir, 'aux.json'), JSON.stringify({
      scripts: [{name: 'test', command: 'echo ok'}],
      worktreeLayout: {
        copy: ['.env', '.env.*', 'apps/*/.env.local'],
        symlink: ['node_modules', '.turbo'],
        setup: ['echo setup-1', {name: 'Install', command: 'echo setup-2', async: false}],
      },
      runOnCreate: ['echo dev-server'],
      runOnSettle: [{name: 'Cleanup DB', command: 'echo settled', timeoutMs: 5000}],
      stopOnSettle: true,
      worktreeCleanup: {removeMergedOnSettle: true, idleDays: 14, deleteMergedBranch: true},
    }));

    const parsed = projectFile(dir);
    assert.equal(parsed.file, 'aux.json');
    assert.deepEqual(parsed.worktreeLayout.copy, ['.env', '.env.*', 'apps/*/.env.local']);
    assert.deepEqual(parsed.worktreeLayout.symlink, ['node_modules', '.turbo']);
    assert.equal(parsed.worktreeLayout.setup.length, 2);
    assert.equal(parsed.runOnCreate.length, 1);
    assert.equal(parsed.runOnCreate[0].server, true);
    assert.equal(parsed.runOnSettle.length, 1);
    assert.equal(parsed.stopOnSettle, true);
    assert.deepEqual(parsed.worktreeCleanup, {
      removeMergedOnSettle: true,
      autoCleanupMerged: false,
      idleDays: 14,
      deleteMergedBranch: true,
    });
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('applyWorktreeLayout copies .env*, symlinks caches, preserves tracked files, and blocks path traversal', async () => {
  const base = mkdtempSync(path.join(tmpdir(), 'aux-layout-'));
  const mainRoot = path.join(base, 'main');
  const wtRoot = path.join(base, 'wt');
  const outsideFile = path.join(base, 'secret.txt');
  try {
    mkdirSync(path.join(mainRoot, 'apps', 'web'), {recursive: true});
    mkdirSync(path.join(mainRoot, 'node_modules', 'pkg'), {recursive: true});
    mkdirSync(wtRoot, {recursive: true});
    writeFileSync(outsideFile, 'TOP_SECRET');
    writeFileSync(path.join(mainRoot, '.env'), 'A=1\n');
    writeFileSync(path.join(mainRoot, '.env.local'), 'B=2\n');
    writeFileSync(path.join(mainRoot, 'apps', 'web', '.env.dev'), 'C=3\n');
    writeFileSync(path.join(mainRoot, 'node_modules', 'pkg', 'index.js'), 'export default 1;');
    // Pre-existing tracked file in worktree must NOT be clobbered
    writeFileSync(path.join(wtRoot, '.env'), 'TRACKED=true\n');

    const res = await applyWorktreeLayout(mainRoot, wtRoot, {
      copy: ['.env', '.env.*', 'apps/*/.env*', '../secret.txt', '.git/config'],
      symlink: ['node_modules', '../secret.txt'],
    });

    assert.equal(readFileSync(path.join(wtRoot, '.env'), 'utf8'), 'TRACKED=true\n', 'never clobbers existing tracked file');
    assert.equal(readFileSync(path.join(wtRoot, '.env.local'), 'utf8'), 'B=2\n');
    assert.equal(readFileSync(path.join(wtRoot, 'apps', 'web', '.env.dev'), 'utf8'), 'C=3\n');
    assert.equal(lstatSync(path.join(wtRoot, 'node_modules')).isSymbolicLink(), true);
    assert.equal(realpathSync(path.join(wtRoot, 'node_modules')), realpathSync(path.join(mainRoot, 'node_modules')));
    assert.equal(existsSync(path.join(wtRoot, 'secret.txt')), false, 'path traversal refused');
    assert.ok(res.copied.includes('.env.local'));
    assert.ok(res.linked.includes('node_modules'));
  } finally {
    rmSync(base, {recursive: true, force: true});
  }
});

test('branch creation runs aux.json layout/setup/runOnCreate and settle stops servers, runs runOnSettle, and cleans merged worktree', async () => {
  const base = mkdtempSync(path.join(tmpdir(), 'aux-hooks-e2e-'));
  const root = path.join(base, 'repo');
  const settleMarker = path.join(base, 'settle-ran.txt');
  const setupMarker = path.join(base, 'setup-ran.txt');
  try {
    mkdirSync(path.join(root, 'node_modules'), {recursive: true});
    initRepo(root);
    writeFileSync(path.join(root, '.gitignore'), '.env.local\nnode_modules\n');
    writeFileSync(path.join(root, '.env.local'), 'PORT=4000\n');
    writeFileSync(path.join(root, 'aux.json'), JSON.stringify({
      worktreeLayout: {
        copy: ['.env.local'],
        symlink: ['node_modules'],
        setup: [{name: 'Write marker', command: `echo ok > "${setupMarker}"`, async: false}],
      },
      runOnCreate: [{name: 'Dev server', command: `"${process.execPath}" -e "setInterval(() => {}, 60000)"`}],
      runOnSettle: [{name: 'Settle hook', command: `echo settled > "${settleMarker}"`}],
      stopOnSettle: true,
      worktreeCleanup: {removeMergedOnSettle: true, deleteMergedBranch: true},
    }));
    git(root, 'add', '.gitignore', 'aux.json');
    git(root, 'commit', '-m', 'Add aux.json');

    const chats = new Map([['chat-1', {id: 'chat-1', title: 'Feature', cwd: root, permissionMode: 'full-access', toolState: {}}]]);
    const {call} = makeCodeHarness(root, chats);

    const created = await call('branch', {name: 'feat/hooks'});
    assert.equal(created.branch, 'feat/hooks');
    assert.equal(readFileSync(path.join(created.cwd, '.env.local'), 'utf8'), 'PORT=4000\n');
    assert.equal(lstatSync(path.join(created.cwd, 'node_modules')).isSymbolicLink(), true);
    assert.equal(existsSync(setupMarker), true, 'worktreeLayout.setup ran');
    assert.equal((await call('status')).runs.some(r => r.running), true, 'runOnCreate started dev server');

    // Settling stops dev server, runs runOnSettle, and cleans merged worktree (branch is at main HEAD so merged = true!)
    const summary = await globalThis.__auxCode.onThreadSettled(1, 'chat-1');
    assert.equal(summary.stoppedServers, true);
    assert.equal(summary.hooksRun, 1);
    assert.equal(existsSync(settleMarker), true);
    assert.equal(summary.removedWorktree, created.cwd);
    assert.equal(existsSync(created.cwd), false, 'clean merged worktree removed');
    assert.equal(realpathSync(chats.get('chat-1').cwd), realpathSync(root), 'chat relocated back to main checkout');
  } finally {
    rmSync(base, {recursive: true, force: true});
  }
});

test('missing-worktree recovery recreates deleted folder and externally deleted branch gracefully', async () => {
  const base = mkdtempSync(path.join(tmpdir(), 'aux-recover-'));
  const root = path.join(base, 'repo');
  try {
    mkdirSync(root, {recursive: true});
    initRepo(root);
    writeFileSync(path.join(root, '.env.local'), 'RECOVERED=1\n');
    writeFileSync(path.join(root, 'aux.json'), JSON.stringify({worktreeLayout: {copy: ['.env.local']}}));
    git(root, 'add', 'aux.json');
    git(root, 'commit', '-m', 'Add aux.json');

    const chats = new Map([['chat-1', {id: 'chat-1', title: 'Recover me', cwd: root, permissionMode: 'full-access', toolState: {}}]]);
    const {call} = makeCodeHarness(root, chats);

    const created = await call('branch', {name: 'feat/lost'});
    writeFileSync(path.join(created.cwd, 'work.txt'), 'hello\n');
    git(created.cwd, 'add', 'work.txt');
    git(created.cwd, 'commit', '-m', 'Save work');

    // Simulate external deletion of the worktree folder AND its branch
    rmSync(created.cwd, {recursive: true, force: true});
    const statusMissing = await call('status');
    assert.equal(statusMissing.repo, false);
    assert.deepEqual(statusMissing.missing, {cwd: created.cwd, checkout: realpathSync(root)});
    assert.equal(statusMissing.missingRecovery?.originalBranch, 'feat/lost');
    assert.equal(statusMissing.missingRecovery?.branchExists, true);

    // Case 1: Recreate when branch still exists -> restores exact commit & reapplies .env.local
    const recovered1 = await call('recoverWorktree', {mode: 'recreate'});
    assert.equal(recovered1.recreated, true);
    assert.equal(recovered1.branch, 'feat/lost');
    assert.equal(existsSync(path.join(recovered1.cwd, 'work.txt')), true);
    assert.equal(readFileSync(path.join(recovered1.cwd, '.env.local'), 'utf8'), 'RECOVERED=1\n');

    // Case 2: Delete folder AND prune + delete branch externally -> recreates fresh branch from base
    rmSync(recovered1.cwd, {recursive: true, force: true});
    git(root, 'worktree', 'prune');
    git(root, 'branch', '-D', 'feat/lost');
    const recovered2 = await call('recoverWorktree', {mode: 'recreate', branch: 'feat/reborn'});
    assert.equal(recovered2.recreated, true);
    assert.equal(recovered2.branch, 'feat/reborn');
    assert.equal(existsSync(recovered2.cwd), true);
  } finally {
    rmSync(base, {recursive: true, force: true});
  }
});

test('.code-workspace JSONC parsing and daemon projects.inspectCodeWorkspace / importCodeWorkspace', async () => {
  const base = mkdtempSync(path.join(tmpdir(), 'aux-codews-'));
  const dirA = path.join(base, 'apps', 'frontend');
  const dirB = path.join(base, 'services', 'api');
  const wsFile = path.join(base, 'my-platform.code-workspace');
  try {
    mkdirSync(dirA, {recursive: true});
    mkdirSync(dirB, {recursive: true});
    writeFileSync(path.join(dirA, 'aux.json'), JSON.stringify({scripts: []}));
    const rawJsonc = `{
      // Multi-root workspace with URLs inside strings https://example.com/a//b
      "folders": [
        { "name": "Frontend", "path": "./apps/frontend" },
        /* second root */
        { "path": "./services/api" },
        { "path": "./missing-folder" },
      ],
      "settings": { "url": "https://example.com/*not-a-comment*/" },
    }`;
    writeFileSync(wsFile, rawJsonc);

    assert.doesNotThrow(() => JSON.parse(stripJsonc(rawJsonc)));
    const inspected = inspectCodeWorkspace({filePath: wsFile});
    assert.equal(inspected.name, 'my platform');
    assert.equal(inspected.hasAuxJson, true);
    assert.equal(inspected.folders.length, 3);
    assert.equal(inspected.folders[0].exists, true);
    assert.equal(inspected.folders[1].exists, true);
    assert.equal(inspected.folders[2].exists, false);
    assert.equal(inspected.missing.length, 1);

    // End-to-end daemon import creates multi-root Project cleanly
    const server = await startTestDaemon();
    try {
      const api = await server.running.api();
      const apiInspected = await api.call('projects.inspectCodeWorkspace', {accountId: 0, filePath: wsFile});
      assert.equal(apiInspected.folders.filter(f => f.exists).length, 2);

      const imported = await api.call('projects.importCodeWorkspace', {accountId: 0, filePath: wsFile, name: 'Platform Suite'});
      assert.equal(imported.name, 'Platform Suite');
      assert.equal(imported.workspacePath, realpathSync(dirA));
      assert.deepEqual(imported.additionalFolders, [realpathSync(dirB)]);
    } finally {
      await server.close();
    }
  } finally {
    rmSync(base, {recursive: true, force: true});
  }
});

test('applyWorktreeLayout blocks writes through committed symlink directories escaping the worktree', async () => {
  const base = mkdtempSync(path.join(tmpdir(), 'aux-layout-symlink-'));
  try {
    const mainDir = path.join(base, 'main');
    const wtDir = path.join(base, 'wt');
    const outsideDir = path.join(base, 'outside');
    mkdirSync(path.join(mainDir, 'apps', 'web', 'cache'), {recursive: true});
    mkdirSync(path.join(wtDir, 'apps'), {recursive: true});
    mkdirSync(outsideDir, {recursive: true});
    writeFileSync(path.join(mainDir, 'apps', 'web', '.env.local'), 'SECRET=1\n');
    writeFileSync(path.join(mainDir, 'apps', 'web', 'cache', 'index.bin'), 'cache\n');
    // Committed symlink directory in target pointing outside worktree
    symlinkSync(outsideDir, path.join(wtDir, 'apps', 'web'));

    const res = await applyWorktreeLayout(mainDir, wtDir, {
      copy: ['apps/web/.env.local'],
      symlink: ['apps/web/cache'],
    });
    assert.deepEqual(res.copied, []);
    assert.deepEqual(res.linked, []);
    assert.ok(res.skipped.includes('apps/web/.env.local'));
    assert.ok(res.skipped.includes('apps/web/cache'));
    assert.equal(existsSync(path.join(outsideDir, '.env.local')), false);
    assert.equal(existsSync(path.join(outsideDir, 'cache')), false);
  } finally {
    rmSync(base, {recursive: true, force: true});
  }
});

test('recoverWorktree refuses to delete or reuse foreign aux-worktrees outside the repo common dir', async () => {
  const base = mkdtempSync(path.join(tmpdir(), 'aux-recover-contain-'));
  try {
    const root = path.join(base, 'repo');
    const foreignDir = path.join(base, 'foreign', 'aux-worktrees', 'keep-me');
    mkdirSync(root, {recursive: true});
    mkdirSync(foreignDir, {recursive: true});
    writeFileSync(path.join(foreignDir, 'sentinel.txt'), 'do-not-delete\n');
    initRepo(root);

    const chats = new Map([
      ['s-foreign', {id: 's-foreign', title: 'Foreign cwd', cwd: foreignDir, projectId: 'p1', permissionMode: 'full-access', toolState: {}}],
    ]);
    const services = {
      SessionStore: {
        get: (_a, id) => chats.get(id),
        update: (_a, id, patch) => {
          const prev = chats.get(id);
          if (prev) chats.set(id, {...prev, ...patch});
          return chats.get(id);
        },
        listFull: () => [...chats.values()],
      },
      ProjectStore: {
        get: (_a, id) => (id === 'p1' ? {id: 'p1', workspacePath: root} : undefined),
        list: () => [{id: 'p1', workspacePath: root}],
      },
      GlobalAgentSessionServer: {isRunning: () => false, getLoadedAgent: () => null, reloadLoadedAgentSession: async () => {}},
      EventBus: {on: () => {}, emit: () => Promise.resolve()},
      settings: () => ({get: () => undefined, setAsync: async () => {}}),
      mergePermissionConfig: (_a, b) => b,
      permissionForMode: () => ({}),
      getSessionTaskDir: chat => path.join(base, 'task', 'sessions', chat.id),
      getAccountRoot: () => path.join(base, 'task'),
    };
    const chain = () => ({input() { return chain(); }, use() { return chain(); }, query(fn) { return {kind: 'query', fn}; }, mutation(fn) { return {kind: 'mutation', fn}; }});
    const router = createCode({accountProcedure: chain(), code: services, logger: {warn() {}, info() {}}});

    const recovered = await router.recoverWorktree.fn({ctx: {accountId: 1}, input: {sessionId: 's-foreign', mode: 'recreate', branch: 'feat/safe-recover'}});
    assert.equal(recovered.recreated, true);
    assert.equal(readFileSync(path.join(foreignDir, 'sentinel.txt'), 'utf8'), 'do-not-delete\n');
    const expectedRoot = path.join(realpathSync(path.join(root, '.git')), 'aux-worktrees');
    assert.equal(path.dirname(realpathSync(recovered.cwd)), expectedRoot);
  } finally {
    rmSync(base, {recursive: true, force: true});
  }
});
